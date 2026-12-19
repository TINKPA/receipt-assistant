# Ledger: schema, deletes, liveness, reconcile, layers, editing

Moved out of `CLAUDE.md` on 2026-12-18 to keep that file small; the text and section names are unchanged, so a citation of the form `CLAUDE.md, "<section>"` resolves here. The never/always rules of this area are also summarised in `CLAUDE.md`.

## Database schema

Postgres, managed by Drizzle migrations in `drizzle/`. `src/schema/` is the source of truth for table definitions. The ledger is double-entry:

| Table | Purpose |
|---|---|
| `documents` | Uploaded receipt images / PDFs / `.eml`. Content-deduped per workspace by `sha256`. Soft delete is `deleted_at`. |
| `document_links` | Many-to-many between `documents` and `transactions`. |
| `transactions` | Ledger header. Writable `status ∈ {draft, posted, reconciled, error}`. `voided` survives in the `txn_status` enum only as a leftover (#170/#173); nothing writes it. Soft delete is `deleted_at`. |
| `postings` | Debit/credit lines under a transaction. Sum-to-zero is enforced by a deferred check trigger. |
| `transaction_items` | Line items under a transaction. |
| `places`, `place_snapshots` | Geocoded merchant location (FK from `transactions.place_id`) and the append-only history of every raw response fetched for it. |
| `merchants`, `brands`, `products`, `owned_items`, `wish_items` | Catalog. |
| `transaction_events`, `derivation_events` | Append-only audit logs: user/agent edits, and re-derive / re-extract runs. |
| `accounts`, `workspaces`, `users`, `workspace_members` | Multi-tenant scaffolding. |
| `ingests`, `batches`, `idempotency_keys`, `reconcile_proposals` | Upload workers, idempotency, reconcile flow. `ingests.document_id` is the stored document; `ingests.current_run_id` is the run that owns a `processing` ingest; `ingests.uploader_note` is the uploader's note (#289, see "Uploader note" below). |
| `agent_runs` | One row per `claude -p` run for a document (ingest or re-extract), written only by the server: writer, session id, model requested and observed, CLI version, turns, tokens, exit, outcome and error class. See "Run records" under "Agent transcripts". |
| `document_extractions` | One immutable row per reading of a document: the extraction record a run handed back under the server writer, as validated, with its errors, warnings and normalisations. `transaction_items`, `derivation_events` and `agent_runs` point back at it through `extraction_id`. Production has written it since the flip to `server_apply` on 2026-11-19; a run under `agent_sql` writes none. See "Extraction records" below. |

An owned item's cost is its linked receipt line unless the user set `owned_items.cost_basis_minor` (base currency, minor units): a carrier-financed phone's receipt shows only the sales tax, because the instalments are on the monthly bill, which is not a receipt. `GET /v1/owned-items?expand=product` returns the figure to use as `effective_cost_minor`. `sale_proceeds_minor` is what the thing was sold or traded in for. Neither column is in `AGENT_GRANTS`, so extraction cannot write them, and the ledger's postings are not changed by either.

A "receipt" surfaces to the user as the pair `(documents row, linked transaction row(s))`. The agent reads a document, then writes a balanced transaction with its postings and items, and a `document_links` row.

Wish items (`wish_items`): capture, place matching and the visit loop are in [`wishes.md`](wishes.md).

### Delete semantics

Receipts can be wrong (mis-shot, wrong merchant, duplicate). Soft and hard delete are both supported on every layer; the user owns the call.

**`DELETE /v1/documents/:id`**
- default: soft delete (sets `deleted_at`). `GET` and link-creation hide the row; `?include_deleted=true` surfaces it. Re-uploading the same bytes resurrects it via the sha256 dedup path.
- `?hard=true`: removes the row and the image file. Refuses with 409 if links exist, unless `?cascade=true`.
- `?cascade=true`: in one DB transaction, also deletes each linked transaction for which this document is the **last live evidence**. Each linked transaction is sorted by whether it is already soft-deleted **before** anything else is asked about it: an already soft-deleted one is **skipped** (left alone, link kept), whatever other documents it has. Of the rest, a transaction that another non-deleted document is still linked to is **kept**: an invoice and a payment confirmation both support one purchase, and deleting either file must not delete the purchase. The ones that are neither go the usual way: `posted` → soft-deleted, `draft|error` → hard-deleted, `reconciled` → **aborts the whole operation with 409, no writes**. A reconciled transaction that is merely kept does not block. The document is soft-deleted and its link rows stay (as on any soft delete), so `restore` brings the association back.
- `?cascade=true&hard=true`: a full purge of the document. Transactions no other live document supports are hard-deleted, soft-deleted ones included; the supported ones only lose the link and get a `document_unlinked` event, and are reported as kept, or as skipped if they were already soft-deleted.
- A cascade answers **200 with a `CascadeDeleteReport`** (`transactions_kept`, `transactions_soft_deleted`, `transactions_hard_deleted`, `transactions_skipped`), not 204: "delete this receipt" can leave the receipt standing when a second document supports it, and `transactions_kept` is how a caller finds out. Every linked transaction is in exactly one list, and a soft-deleted one is never under `transactions_kept`. A delete without `cascade` is still 204.
- Every `hard_deleted` event, from any path, carries in its payload what the delete is about to erase: `transaction_id` (the FK nulls the column when the row goes, so the payload copy is the only pointer back, #202), `prior_status`, and `prior_deleted_at` (since when the row had been soft-deleted, or null). `check-ledger` dates a hard delete from it.
- A transaction's `version` does not move when its documents do. Its ETag does: see "ETags" under "HTTP error contract".

**`POST /v1/documents/:id/restore`** clears `deleted_at`.

**`DELETE /v1/transactions/:id`**
- default: soft delete. The row drops out of every money query; `POST /v1/transactions/:id/restore` brings it back.
- `?hard=true`: physical delete (postings and document_links cascade via FK).
- `reconciled` rejects both with 409.
- `If-Match` sent as the whole ETag must match its documents part too: 412, nothing deleted, when a document was linked, unlinked, deleted or restored since the tag was issued. The bare `W/"<version>"` form is held to the version only. See "ETags" under "HTTP error contract".

The `reconciled` guard exists because that state means the row has been matched to a bank line. Erasing it without unreconciling first leaves the bank side hanging.

### What counts as a live transaction

A transaction is **live** when `status IN ('posted','reconciled') AND deleted_at IS NULL`. A soft delete leaves `status = 'posted'`, so a status filter alone treats a deleted row as live; that is how a receipt re-uploaded after its transaction was deleted came to be closed as a duplicate of the deleted row.

The definition lives in the database as the view `ledger_live_transactions` (migration 0040), exposed to code as `liveTransactions` in `src/db/live.ts`. It has the columns of `transactions`.

- Read it wherever the question is "is this in the ledger". The dedup probes that live in code do: the byte-level probe in `src/routes/ingest.service.ts`, the pHash neighbour query and the `near_dup` guard in `src/ingest/worker.ts`, both passes in `src/reconcile/dedup.ts`, and the apply step in `src/reconcile/engine.ts`. Re-extract (`reExtractDocument`) uses it to pick the target when a document links to several transactions and only one is live.
- Keep reading `transactions` where deleted rows are wanted on purpose: restore, `include_deleted`, hard delete, audit, and anything that must tell "missing" from "deleted".
- Not yet moved: the hand-written predicate is still in `src/routes/reports.ts`, `accounts.ts`, `merchants.ts`, `brands.ts`, `src/insights/discover.ts`, and in the extraction prompt's own candidate query.
- **One dedup layer still ignores liveness: the agent's Message-ID pre-check** (`src/ingest/prompt.ts`, result set (3) of Turn A). It matches any earlier document with the same Message-ID, whether or not that document still has a live transaction, and closes the ingest as `done` with no transaction and `error = 'duplicate Message-ID'`; the worker accepts that as the one legitimate zero-transaction `done`. So an email re-forwarded after its transaction was deleted is not extracted again. This is the email twin of the byte-level case fixed above. Fixing it is a prompt change (join the check to the view, and deal with the `(workspace_id, message_id)` unique index when the new copy is stamped), so it needs a `PROMPT_VERSION` bump and the `--with-claude` cases of `eval-dedup`.
- The view is `SELECT t.*`, expanded at creation. A migration that **drops or retypes** a `transactions` column must `DROP VIEW` first and recreate it after; a migration that **adds** one must re-run the `CREATE OR REPLACE VIEW` for the column to show through. Postings and line items have no view: join them to this one.

### Reconcile proposals: apply, undo, stale

A dedup proposal names a `duplicate` (the newer row, unless that one alone is `reconciled`: a row matched to a bank line always survives) and a `duplicate_of` (the survivor). Status moves `proposed` → `auto_applied` | `user_applied` → `reverted`, or `proposed` → `rejected` | `stale`.

- **Apply** (`src/reconcile/engine.ts::applyDedupProposal`, used by auto-apply and by `POST /v1/batches/:id/reconcile/apply`) is one DB transaction: move the duplicate's document links to the survivor, soft-delete the duplicate, write an event on both rows, and store which links moved in `payload.applied.links`. It refuses when either row is not live, when the duplicate is `reconciled`, or when the two rows moved money in different directions. Direction is the class of the row's profit-and-loss legs (expense, income, both, neither) plus the sign of their total, then `metadata.flow` / `refund_of`; `directionLateral` and `flowsDisagree` in `src/reconcile/dedup.ts` are the one definition, shared with detection.
- **Undo** (`POST /v1/batches/:id/reconcile/undo`) restores the duplicate and moves those links back. For proposals applied before links were recorded it rebuilds the list from ingest history and link timestamps and reports `links_source: "inferred"`; it refuses rather than restore a row with no documents. **It does not restore a row with no live document either**: when every document the apply moved has since been deleted (a cascade delete of the moved document keeps the survivor and tombstones or removes the file), the proposal is skipped with `no_live_document: …`, the duplicate stays deleted and the proposal stays applied. Restore the document and undo again; if the file is gone for good, the row can still be brought back deliberately with a plain transaction restore. A duplicate that had no document when it was folded is restored as it was. **The same holds from the survivor's side**: when the survivor's own documents have all been deleted since the apply (a cascade of its own receipt keeps it, because the moved document still supports it), taking the moved documents back would leave it live with no live document, so the proposal is skipped with `survivor_no_live_document: …`. Restore one of the survivor's own documents, or delete the survivor, then undo again. A survivor that never had a document of its own (a manual entry) goes back to having none, as it started. Applies that built on each other (C folded into B, then B into A) are undone newest first: undo of the inner one is refused with `survivor_folded: undo proposal <id> … first`. A plain `POST /v1/transactions/:id/restore` on a row dedup removed still brings it back without its documents and leaves the proposal applied; run undo for that proposal afterwards (it moves the links and reports `restored: false`). `check-ledger` reports that state as `applied-duplicate-gone`.
- **Stale**: an open proposal naming a row that is no longer live is closed as `stale` by the next reconcile in the workspace. No ledger row changes.
- A pair is proposed once per workspace, whatever batch sees it; `stale` is the only status that lets it be proposed again.

What the detector will and will not propose is documented at the top of `src/reconcile/dedup.ts`. Two of its rules are heuristics, not proofs: the ±3-day window, and "two or more other same-total rows at the same merchant in that window means a recurring charge". The second threshold was chosen from the proposals on file in November 2026, and it has a known cost: three or more copies of one receipt that carry no printed identifier look like a recurring charge and get no proposal. A match on any of the five identifier keys can auto-apply (score 1.0), not only `order_number` and `payment_id` as before; an order, invoice or booking paid in two equal charges within three days at one merchant on one card would therefore be folded. It is recorded and undoable.

The byte-level probe is check-then-insert, so `createBatchFromFiles` runs one request at a time per workspace (an in-process chain, like reconcile's): the same bytes arriving in several requests at once are extracted once.

`scripts/check-ledger.ts <postgres-url> [--verbose] [--allow=<check>,…]` is a SELECT-only sweep (the session is opened read-only) that exits non-zero when a dedup or `near_dup` ingest points at a transaction that was not live when the ingest closed, an open proposal names a non-live row, an applied proposal's survivor was not live when it was applied or its duplicate is live again, a live document is linked only to non-live transactions, a live transaction that has (or had) a document has no live one left, a row sits deleted as the duplicate of a row whose money moved the other way, or un-retired items hang under a deleted transaction. A row deleted after the ingest or proposal pointed at it is a later decision and is not reported: a soft delete is dated by `deleted_at`, a hard delete by its `hard_deleted` event (`payload.transaction_id`, `prior_status`, `prior_deleted_at`). A missing row with no such event, or one that was already soft-deleted when the pointer was written and purged later, is still reported. It does not use the view, so it also runs against a database migration 0040 has not reached.

Three of its checks stay red under ordinary use and are what `--allow` is for: `document-has-live-txn` (a transaction was deleted and its document kept), `txn-has-live-document` (its mirror image: a document was deleted on its own with a plain `DELETE /v1/documents/:id`, or a transaction was restored after a cascade took it and its document; manual entries, which never had a document, are not looked at) and `items-under-live-txn` (nothing retires a deleted transaction's line items, and the item and product reads do not look at the parent's `deleted_at`). `--allow` only takes them out of the exit code; they are still counted and printed. `txn-has-live-document` is there for the same state reached without anyone choosing it. The cascade delete removes a transaction with its last live document, and undo refuses from both sides (`no_live_document` for the duplicate it would restore, `survivor_no_live_document` for the survivor it would strip), so neither creates it. A plain document delete that runs while a cascade of the transaction's other document is deciding still can, but only as the same end state as running the two one after the other. A gate built on `--allow` (after a deploy, say) names all three, plus any check the existing data already fails.

## The three-layer data model (#80)

Every derived value belongs to one of three layers, and the rule is that a lower layer can always be re-run without destroying a higher one.

| Layer | What it is | Examples |
|---|---|---|
| 1. Raw | What we fetched or were given, kept verbatim | the document file, `places.raw_response`, `place_snapshots` |
| 2. Projection | Derived from Layer 1 by a prompt or by code | `transactions.payee` / `occurred_on`, items, `places.display_name_*` |
| 3. User truth | An explicit user decision | `places.custom_name`, `transactions.narration`, `owned_items.cost_basis_minor` / `sale_proceeds_minor`, any field the user PATCHed |

### Provenance: `metadata.extraction`

Every transaction the agent writes carries the prompt and model it ran under:

```jsonc
{
  "extraction": {
    "prompt_version": "<PROMPT_VERSION>",       // src/ingest/prompt-contract.ts
    "prompt_git_sha": "<build-info gitSha>",
    "model":          "<EXTRACTION_MODEL>",     // CLAUDE_MODEL env (both compose files pin it), else "cli-default"
    "source":         "ingest" | "re-extract",
    "ran_at":         "<wall-clock at COMMIT>"
  }
}
```

`CLAUDE_MODEL` is pinned to `claude-sonnet-5` in both compose files and is passed as `--model` to both agents. Before the pin it was unset, the CLI chose, and rows said `cli-default`; the surviving transcripts (from 2026-09-25) show that default ran `claude-opus-5` until the switch to the setup-token on 2026-10-08 and `claude-sonnet-5` since. An override in `.env` must be a full model id, never an alias such as `sonnet`, because the stamp is the literal string.

Rows whose `prompt_version` differs from the source tree's are the ones worth re-extracting. Rows ingested before this existed have `metadata.extraction = NULL`; treat that as "unknown version, eligible". `model` here is what was *requested*; the model that actually answered is on the run's `agent_runs.model_observed` (`metadata.extraction` carries no run id yet, so join on `agent_runs.ingest_id = transactions.source_ingest_id`). `documents.ocr_model_version` records the model that produced `ocr_text` (NULL on old rows; no backfill is possible). `places.metadata.derivation` is the same idea for a place row.

### Three ways to re-run a layer

| Endpoint | Re-runs | Calls out to | Writes |
|---|---|---|---|
| `POST /v1/places/:id/re-derive`, `POST /v1/admin/re-derive?scope=places` | Layer 2 of a place, from the stored `raw_response` | nothing | `places` projection columns, one `derivation_events` row |
| `POST /v1/places/:id/refresh` | Layer 1 of a place, then re-derive | Google Places v1 (en + zh-CN) | a `place_snapshots` row, `places.raw_response`, then as re-derive |
| `POST /v1/documents/:id/re-extract` | Layer 2 of a transaction, from the document file | `claude -p` | `payee` / `occurred_on` / `occurred_at` / items on the linked transaction, `documents.ocr_text`, one `derivation_events` row, one `agent_runs` row |

**Re-derive** is pure TypeScript: `src/projection/derive.ts::projectPlace(rawResponse)` encodes the place-naming rules (CJK extraction, branch-suffix stripping, the `is_native` heuristic with its `GLOBAL_ENGLISH_BRANDS` allowlist). The rules are stable enough to encode once, and an LLM call per place would cost 5–15 s each on the batch path for no gain. When you change them, bump `PROJECTION_VERSION` in the same PR and run the admin batch endpoint after deploy.

Re-derive **overwrites** projection columns (not COALESCE: NULL is a valid new value), with two exceptions kept in `src/routes/places.service.ts::reDerivePlace`:
- `places.custom_name` is never in the UPDATE column list. A new Layer 3 column on `places` must be added to that allowlist.
- zh names whose `display_name_zh_source` is `photo_ocr` or `receipt_ocr` are preserved. They came from a storefront photo or the receipt, which the projection never sees, so "Google has no Chinese name" must not erase them.

`lat`, `lng` and the legacy `formatted_address` are physical facts set at fetch time and are not touched.

It does not cascade to `merchants`: `merchants.canonical_name` / `brand_id` / `category` come from the agent reading the **receipt**, and `merchants.address` / `lat` / `lng` from `src/enrichment/merchants.ts`, so a change in a place's projection creates no inconsistency there.

**Refresh** (`src/google/places-fetch.ts::fetchPlaceV1Dual`) inserts the snapshot and updates `raw_response` in one transaction, then calls `reDerivePlace`, which opens its own. A crash between the two leaves Layer 2 stale until the next refresh, and one duplicate snapshot; both are harmless. It returns 503 when `GOOGLE_MAPS_API_KEY` is unset and 502 with the upstream status when Google answers non-2xx, so a caller can tell a dead place id from a bad day at Google. There is no Yelp client; the `yelp_*` columns are placeholders.

**Re-extract** (`src/routes/documents.service.ts::reExtractDocument`, prompt in `src/ingest/reextract-prompt.ts`) tells the agent to UPDATE the existing transaction, never INSERT. It needs exactly one linked transaction: zero is a 422, and more than one is a 422 unless the caller passes `?transaction_id=`. The service snapshots before and after, diffs, and writes the `derivation_events` row. It also records the run in `agent_runs` (`kind='re_extract'`) before the spawn, with the before snapshot, and finishes it with the outcome, the after snapshot and the event id; a run that fails still leaves that row, which is then the only record of what the transaction looked like before the agent touched it. The response carries `outcome` (`written` | `no_change`): key any tooling on that, never on a timestamp (#167). It does not touch postings (a re-run could change amounts and break sum-to-zero), `place_id`, `merchant_id` or `document_links`.

It is synchronous and bypasses `MAX_CLAUDE_CONCURRENCY`, so run calls strictly one at a time. Running it twice under the same prompt and model should leave the transaction unchanged apart from `metadata.extraction.ran_at`; `ocr_text` may differ slightly because vision OCR is not deterministic.

### Layer 3 on `transactions`

`src/projection/layer3.ts` lists the columns re-extract must not overwrite.

- **Hard**: `status`, `deleted_at`, `trip_id`, `narration`, `id`, `workspace_id`, `source_ingest_id`, `created_by`, `created_at`, `version`. Extraction never writes these, so the re-extract UPDATE simply does not name them. `version` is the exception: always `version + 1`. Since migration 0041 the agent's database role also has no UPDATE privilege on any of them except `version` (see "Agent sandbox"), so nothing that goes through the agent's own `$DATABASE_URL` can write them, whatever the prompt says.
- **Soft**: `payee`, `occurred_on`, `occurred_at`. Extraction writes them and the user may override them. `updateTransaction` sets `metadata.user_edited.<field> = true` whenever a PATCH names one, and the re-extract SQL wraps each in a CASE that keeps the current value when the flag is set:

```sql
payee = CASE
  WHEN (metadata->'user_edited'->>'payee')::boolean IS TRUE THEN payee
  ELSE '<NEW_PAYEE>'
END
```

Once flagged, a field is read-only to re-extract. The flag is a boolean, not a timestamp: when the edit happened is in `transaction_events`.

### Editing a transaction through the API

Three rules keep an ordinary API call from destroying ledger data. All three are checked by `scripts/smoke-ledger-api-safety.ts` (below).

**`PATCH /v1/transactions/:id` merges `metadata`, it never replaces it** (RFC 7396, `src/projection/metadata-patch.ts`). Objects merge recursively, `null` removes a key, and `metadata: {}` changes nothing. One refinement of the RFC: a value sent back exactly as stored is left as stored, nested nulls included, so GET → change a key → PATCH the whole object back is safe (strict RFC 7396 would strip every null inside the echoed values, and most rows carry nulls inside `items` and `ocr_audit`). Only the top-level keys that moved are written, as a jsonb expression, so untouched keys never round-trip through JavaScript. This matters because the deployed web client sends `metadata: {}` on every save: the OpenAPI schema used to give the field `default: {}`, and openapi-typescript renders a defaulted property as required. PATCH request schemas use `MetadataPatch` (no default) for that reason; do not put `Metadata` on a PATCH body. The other three PATCH routes that take `metadata` (accounts, owned items, wish items) follow the same rule through `metadataPatchSet`; none of them has server-owned keys.

**Some metadata keys belong to the server.** `SERVER_OWNED_TX_METADATA_KEYS` lists the provenance and bookkeeping keys (`extraction`, `extraction_history`, `re_extracted_at`, `source`, `source_ingest_id`, `classification`, `ocr_audit`, `allocation_audit`, `enrichment_skipped`, `photo_ocr`, `receipt_ocr_zh`, `items`, `merge_audit`, `near_dup_check`, `fx`, `points`, `user_edited`, and `mirror_account` and `printed_totals`, which only the server applier writes), each cited to the code that writes it. A PATCH that would change or remove one is a 422 (`server_owned`); echoing the current value back is a no-op. Receipt facts and projections (`order_number`, `merchant`, `category_hint`, `flow`, …) stay client-writable. **When you add a server-side writer of `transactions.metadata`, add its key to that list in the same PR.** The `updated` event stores old and new values of the head fields and of only the metadata keys that moved.

**Posting mutations** (`POST|PATCH|DELETE …/postings`) are refused with 409 on a `reconciled` (`transaction-reconciled`) or soft-deleted (`transaction-deleted`) transaction, and `resolvePostingMoney` in `src/routes/transactions.service.ts` decides the base-currency side for create, add and update alike:

| Posting currency | `fx_rate` / `amount_base_minor` |
|---|---|
| workspace base | server sets `amount_base_minor = amount_minor`, `fx_rate = NULL`; a different client value is a 422 |
| foreign cash | both required together; a patch that changes `amount_minor` or `currency` must restate them |
| points (`*_PT`) | both, or neither (the server applies the programme valuation) |

The pair is not checked against `amount_minor × fx_rate`: the FX pass settles rounding residue onto one leg, so the product is only approximate. `fx_rate` itself must fit the column (`numeric(20,10)`): below 10^10, and for cash not so small that it is stored as zero.

Every If-Match-guarded mutation takes the head row's lock (`lockTransactionRow`, `SELECT … FOR UPDATE`) before checking the version, so two requests with the same If-Match cannot both win, and a background pass that writes `metadata.fx` / `metadata.points` cannot be overwritten by a concurrent PATCH.

**Lock order: postings (in id order), then transaction head rows (in id order), then the document row.** One rule for every path that locks more than one of them. Keep new code on it.

- *Postings before the head row.* The FX and points passes update a transaction's postings and then its `metadata` in one DB transaction, so anything that writes or deletes existing postings takes their locks first: `lockPostingRow` in posting PATCH/DELETE, `lockPostingRowsOf` in the two hard-delete paths (`deleteTransaction`, the document cascade), whose FK cascade would otherwise reach the postings after the head row. A writer that goes head-first deadlocks with a pass: Postgres aborts one of them after a second, and when the pass is the victim a foreign leg is left unconverted.
- *Head rows before the document row.* Dedup apply and undo (`src/reconcile/engine.ts`) lock the proposal, then both transaction rows, and only then touch a document: inserting a `document_links` row makes the foreign key take `FOR KEY SHARE` on it, and undo reads the liveness of the moved documents and of the survivor's own under `FOR SHARE`, which also makes a plain document delete or restore wait instead of changing the answer before the undo commits. `DELETE /v1/transactions/:id` with a whole ETag reads the transaction's documents the same way, after its head row. The server applier (`src/ingest/apply/write.ts`) locks the attach target `FOR UPDATE`, or inserts the new transaction and its postings, before `linkDocumentIn` takes the document, and stamps the document last; its prologue only reads the document. Re-extract's SQL updates the transaction and then the document in one `BEGIN … COMMIT`. `cascadeDeleteDocument` (`src/routes/documents.service.ts`) used to lock the document first and the transactions after, and deadlocked with an apply or undo fired at the same pair (86 of 160 staged pairs on 7940db6; 0 of 240 since) and with re-extract's order (3 of 3). It only knows its transactions through the document's links, so it now reads the links without a lock, locks postings and head rows, locks the document `FOR UPDATE` last, and reads the links again. `FOR UPDATE` blocks the foreign key's `KEY SHARE`, so from then on no link to that document can be added; if the second read names a transaction the first did not (an apply or undo moved the document while the cascade waited), the attempt rolls back and starts over on the new link set (logged as `[documents] cascade delete of … starting over`), four times at most, then 409 `concurrent-update`.
- *Why not a weaker lock on the document, taken first.* `FOR NO KEY UPDATE` does not conflict with `KEY SHARE`, so it would also stop the apply/undo deadlock. It would not stop the one with re-extract, which holds the transaction row and then updates the document, and it would let a link be added to a document that is being deleted, so the cascade could act on a link set that is no longer true.
- *Linking.* A bare `INSERT INTO document_links` takes its foreign keys' `KEY SHARE` locks document first (the FK triggers fire in name order), against the rule. `linkDocumentIn` (`src/routes/documents.service.ts`) therefore takes both itself, transaction then document, inside its caller's DB transaction, and checks that the document is not deleted under that lock; `linkDocumentToTransaction`, behind `POST /v1/documents/:id/links`, runs it in a transaction of its own. A caller that already holds other head rows calls `linkDocumentIn` after them and before touching the document. The extraction agent's attach branch (`src/ingest/prompt.ts`, "ATTACH") still inserts the link and then updates the transaction, so it is outside the rule; it links a document uploaded moments earlier, and moving it onto the rule is a prompt change (bump `PROMPT_VERSION`).
- A plain document soft delete, restore or unlink writes one row and holds nothing else, so it cannot be part of a cycle (it may wait on a `FOR SHARE` above, never the other way round). Do not add a second lock to one of them without placing it in the order above; this is one reason the transaction ETag is derived from the documents instead of being bumped by them.

A deadlock or serialization failure that happens anyway (SQLSTATE `40P01`, `40001`) is a 409 `errors/concurrent-update` with `Retry-After: 1`, never a 500: the whole DB transaction rolled back, nothing was written, and the same request can be sent again. Apply and undo report it per proposal as `apply_failed (sqlstate 40P01); nothing was changed`.

```bash
# Sandbox or throwaway DB only: it writes fixtures (and refuses port 3000).
npx tsx scripts/smoke-ledger-api-safety.ts --base=http://<host>:<port> \
  --pg=postgresql://postgres:postgres@<host>:<pgport>/receipts
```

### Audit queries

```sql
-- Every re-derive / re-extract of one entity ('place' or 'document')
SELECT entity_id, prompt_version, prompt_git_sha, model, ran_at, changed_keys
  FROM derivation_events
 WHERE entity_type = 'place' AND entity_id = $1
 ORDER BY ran_at DESC;

-- Every raw response ever fetched for a place
SELECT place_id, source, fetched_at, fetched_by_sha
  FROM place_snapshots
 WHERE place_id = $1
 ORDER BY fetched_at DESC;
```

A `derivation_events` row is written before the UPDATE, in the same transaction, even when `changed_keys = []`, so a no-op run is still a known-good checkpoint. To roll back a bad run, write the row's `before` jsonb back and insert a new event recording the rollback. The ingest prompt inserts a `place_snapshots` row in the same statement as the `places` upsert, on every visit, cached or not; `fetched_by_sha` is NULL on rows the original migration backfilled.
