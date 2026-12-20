# Extraction operations: prompt versions, records, applier, worker, uploader note

Moved out of `CLAUDE.md` on 2026-12-18 to keep that file small; the text and section names are unchanged, so a citation of the form `CLAUDE.md, "<section>"` resolves here. The never/always rules of this area are also summarised in `CLAUDE.md`.

The design is in [`server-writer.md`](server-writer.md); this file is the operational side: where the code is, how to run its checks, what its logs mean.

### When to bump `PROMPT_VERSION`

Bump in the **same PR** as the prompt change. Ingest and re-extract share the one constant.

| Change | Bump? |
|---|---|
| New self-check block, new required field, fundamentally different reasoning flow | **Yes** (minor or major) |
| New tool exposure (e.g. the agent gains a new Bash command pattern) | **Yes** |
| Wording polish, typo fix, whitespace, log-only edit | **No** |
| Reordering existing instructions without semantic change | **No** |

The version is a flat string (`"3.3"`, `"3.3.1"` for a small additive iteration, `"4.0"` for a clean break). Bumping on every commit floods the field with noise and makes the re-extract eligibility filter useless.

**The legacy rendering is frozen while wave 1 is in flight.** `npm run build` runs `scripts/check-prompt-render.ts`, which renders the ingest prompt (`writer: 'agent_sql'`) and the re-extract prompt for fixed contexts that reach every branch the templates take on their context, and compares SHA-256 hashes with `scripts/prompt-render.golden.json`. The golden was taken before wave 1 touched a prompt file. The git sha, `EXTRACTION_MODEL`, the curated lessons body and the clock are pinned or normalised first, so only template text counts. Because the lessons body is normalised away, the same script also checks it against `lessons.md` directly: every untagged and `[write]` lesson in order with the tag removed, no `[record]` lesson and no tag text. A failure means the text production runs has changed: take the change out of the legacy rendering. Never update the golden to make it pass; `--update-golden` exists for the day the legacy writer is retired. `--dump=<dir>` writes the normalised renderings for a `diff -r` against the base commit.

Wave 1 adds constants for the server writer, live in production since the flip of 2026-11-19. Until the agent-SQL writer is retired two prompt lines are live, told apart by `metadata.extraction.writer`:

| Constant | Value | Versions | Bump when |
|---|---|---|---|
| `PROMPT_VERSION` (`prompt-contract.ts`) | `"3.4"`, frozen | the legacy rendering (`writer: 'agent_sql'`) and re-extract | as above; in practice never, because the golden check above refuses any change to that text |
| `RECORD_PROMPT_VERSION` (`prompt-contract.ts`) | `"4.1"` (4.1: the uploader note, #289) | the record rendering of the ingest prompt (`writer: 'server_apply'`) | any semantic change to that rendering, under the same rules as above |
| `EXTRACTION_CONTRACT_VERSION` (`src/ingest/contract/v1.ts`, re-exported by `prompt-contract.ts`) | `1` | the shape of the extraction record | any change to the zod shape, always together with `RECORD_PROMPT_VERSION` |
| `APPLIER_VERSION` (`src/ingest/apply/version.ts`) | `"1.1"` (1.1: rule 2 (iii), `issuer_pair`, #291) | the rules that turn a record into ledger rows | any change to a projection, dedup or catalog rule; no prompt bump |

When the legacy writer is retired the prompt constants collapse into one `PROMPT_VERSION = "4.0"`.

One exception was taken on purpose: the tender decisions of November 2026 (`debit_card`, gift cards to Cash, the mixed-tender flag), and after the P3 smoke the dates booked as printed, the misread-key attach and the record rendering's turn economy, went in under contract 1, record prompt 4.0 and applier 1.0, because no record had yet been written outside throwaway and sandbox databases (production's `document_extractions` was empty; check it read-only before relying on this). **The exception ends with the first P4 A/B trial.** From then on any change to the record rendering bumps `RECORD_PROMPT_VERSION`, any change to a projection, dedup or catalog rule bumps `APPLIER_VERSION`, and any change to the record's shape bumps `EXTRACTION_CONTRACT_VERSION` (with the prompt version), so every trial's rows name the text and rules that produced them. The known gaps the A/B treats as known (one store read as two brand slugs; a purchase paid wholly from a balance has total 0, which some legacy rows ignore) are under "Known gaps" in the design doc.

### Extraction records (`document_extractions`, wave 1)

Under the server writer (`EXTRACTION_WRITER=server_apply`) the agent writes no SQL: it ends its final message with an optional ```` ```receipt-text ```` block and one ```` ```json ```` extraction record, and the server validates and stores the record and derives the ledger from it in code. The design is in [`docs/server-writer.md`](docs/server-writer.md): why the agent no longer writes, the run flow, the contract, validation and its rule ids, the repair round, the evidence store, the apply, the duplicate decision, the accounts and tenders, the metadata, the outcomes, and the rollout. This section and the next two say where the code is, how to run its checks and what its logs mean. Production has run it since the flip of 2026-11-19; rows written before that came from the legacy path.

| Where | What |
|---|---|
| `src/ingest/contract/v1.ts` | the record as zod, `.strict()` everywhere, and `renderContractForPrompt()`, which builds the prompt's description of the record from the same schema. The source of truth for the record's shape. |
| `src/ingest/contract/validate.ts` | normalisations, errors and warnings, each with a stable rule id; `renderRepairRequest`; `diffRepair` |
| `src/ingest/contract/artefact.ts` | finding the record in stdout or the transcript, the size caps, `pgSafeText` |
| `src/ingest/records.ts` | the only writer of `document_extractions` |
| `src/ingest/prompt.ts` and the modules it stitches | the record rendering, `buildExtractorPrompt({ writer: 'server_apply', … })`: every write-specific block is `forWriter(writer, legacyText, recordText)`. Lessons tagged `[write]` in `lessons.md` are left out of it and `[record]` lines are its own; see the file's header. Its context carries `googleKeySet`, which the worker fills (`childEnvHas` in `src/claude.ts`) so the prompt says whether the key is set and the agent never spends a turn testing or printing it; the rendering also rules out idle tool calls and folds the PDF text read and the two Phase 3a lookups into one command each ("Two renderings of one prompt" in the design doc). |
| `src/claude.ts` | the `extraction_record` profile (Bash, Read, Write; `GOOGLE_MAPS_API_KEY` only; no `DATABASE_URL`) and `runClaude`'s `resumeSessionId`, which only server code fills, with the session id it minted for the run |
| `src/ingest/extractor.ts::runRecordExtraction` | spawn, parse, validate and the repair rounds; writes nothing |

**The writer flag.** `EXTRACTION_WRITER` (`agent_sql` | `server_apply`, default `server_apply` in production's compose file since the flip of 2026-11-19, `agent_sql` in the sandbox's) picks, per run, between the legacy path and the server writer; any other value is logged once and runs `agent_sql`. `EXTRACTION_REPAIR_ROUNDS` (0–2, default 1; an integer outside the range is clamped, anything else is the default) is how many times an invalid record goes back to its session; only the server writer reads it. Both are read again for every run, and the boot line `⚙️  Ingest worker ready (…, writer …)` says what a run started now would use. Set `EXTRACTION_REPAIR_ROUNDS=0` on a CLI where `probe-cli`'s gating checks fail.

`scripts/check-contract.ts` exercises every rule with synthetic records and runs before every build. `scripts/check-extraction-records.ts --disposable --db=<throwaway>` checks the table, the immutability trigger, the current-record index and the writer against a real Postgres; run it after touching the table or `records.ts`. A record row is immutable, so a warning found while a record is applied is on the run's `apply_report`, never on the record.

### The server applier (`src/ingest/apply/`, wave 1)

The code that turns a stored record into ledger rows. The worker calls it under `EXTRACTION_WRITER=server_apply` and for a record stub (next section); nothing calls it on the `agent_sql` path. The design is under "applyExtraction", "Attach or insert", "Accounts and postings" and "Transaction metadata" in [`docs/server-writer.md`](docs/server-writer.md), and the short labels its comments use (T1, X9, hole 5, insert step c) under "Labels used in the code".

| File | What |
|---|---|
| `index.ts` | the entry points: `recordExtraction` (T1), `closeRunWithoutRecord`, `applyExtraction` (T2), `applyMessageIdDuplicate`, `reapplyRecord`, `dryRun`, `runPostCommitPasses`; the retry loop and the failure close |
| `write.ts` | the apply transaction's body: prologue and run fence, the branches, the document stamp, the ingest close, the run finish |
| `project.ts` | the pure projection: postings, the paying account by tender (`MIRROR_BY_METHOD`), items, owned items, parties |
| `accounts.ts` | the chart of accounts as `project` takes it |
| `metadata.ts` | `transactions.metadata` as a fixed key set (`APPLIER_METADATA_KEYS`) |
| `catalog.ts`, `places.ts` | the catalog and place writes; every value is a bound parameter |
| `candidates.ts`, `decide.ts` | the duplicate candidates, read after `takeWorkspaceApplyLock`, and the pure attach-or-insert decision. It reuses `IDENTIFIER_KEYS`, `compareIdentifiers`, `flowsDisagree` and `cardLast4` from `src/reconcile/dedup.ts`; change those there. An identifier alone never attaches, and a conflicting key blocks an attach, with one exception (rule 2 (ii), tiebreaker `hard_tuple_misread`): exactly one key conflicts and its two values, four characters or more, are the same length and differ in one character; at least two other keys match under the same key with two different values, one of them `payment_id` or `approval_code` (a second charge, such as a second refund under one order, carries its own); the hard tuple holds and the cards agree. That reads one checkout whose key was misread; the attach flags the target for review (`near_dup_check`, the reason naming the key and the two-charge alternative, also in `merge_audit` and `apply_report`), and an `uncertain` verdict on the target a person had dismissed is kept as `distinct`. The exception lives here only: `src/reconcile/` is shared with the legacy writer and unchanged. Rule 2 (iii), `issuer_pair` (#291): same total and merchant, no identifier or card conflict, times within three minutes, and the documents are emails from different issuers (merchant receipt + payment processor receipt of one checkout). |
| `fingerprint.ts` | the fields two writers must agree on for one document, canonicalised and hashed |
| `review.ts` | the record's own review reasons, read off its stored validation report: every flag in `audit.review_flags` (`date_unresolved` at any date; with a date after the upload, booked as printed), and a repair round that changed the date, the time or money |
| `version.ts` | `APPLIER_VERSION` |

**Dates are booked as printed.** A date the document does not print is never booked silently (the owner's rule). A date more than two days after the upload is the error `future_date` unless the record flags `date_unresolved`; then it is the warning `future_date_unresolved`, the transaction is booked on the printed date, and it is flagged for review. The repair request for `future_date`, Check A step 5 of the record prompt and its repair paragraph all ask for the same thing: an earlier printed charge date; where the document prints only service dates, the email's Date header or the PDF's creation date as the charge date; otherwise the same date flagged; never another. `date_unresolved` flags the insert at any date, as does every other flag the reading puts in `audit.review_flags` (`total_unresolved`, `handwritten_amount`, `partial_document`, `needs_review`): the lessons have the agent book an upload date or a file's mtime as `date_unresolved` when nothing is printed. A repair round whose reply changed `facts.occurred_on`, `facts.occurred_at` or a money field also gets the insert flagged (`validation.repairs[].changed` records what each round changed). The flag is the mixed tender's: `metadata.near_dup_check.flagged_for_review` with the reason first; an attach only lists the reasons in `apply_report.review.noted`. See "The repair round" and "Review flags from the reading" in the design doc.

**When an apply fails.** The ingest errors with `apply failed: <code>` (the codes are listed under "Failures and retries" in the design doc), the run ends `failed` / `apply` with the failure in `apply_report`, and the record stays valid and unapplied. `account_missing` is a chart of accounts the applier does not expect, a seeding fault, not a bad reading. The log lines:

- `[apply] ingest=<id>: attempt N failed (<code>); retrying`: a 40001, 40P01, 55P03 or a changed attach target, retried in-process; three attempts in all.
- `[apply] ingest=<id> run=<id> failed after N attempt(s):` with the error, or `fenced out after …` for a run that lost its ingest (which leaves the ingest alone).
- `[apply] place <google id> not fetched: <why>`: the warning `place_fetch_failed`; the apply went on without a place. A missing `GOOGLE_MAPS_API_KEY` says so.
- `[apply] could not finish run <id> after its failure:`: the ingest's close committed anyway; the run stays `running` until boot recovery abandons it.

A HARD document delete and an apply can meet in a 40P01 (the delete reaches the ingest row the apply holds, through `ingests.document_id ON DELETE SET NULL`). Nothing is lost: the delete answers 409 `concurrent-update` (retry it), or the apply retries, finds the document gone and errors its ingest (`document_missing`). The lock order behind this is under "Lock order" in the design doc.

**Checks.** `scripts/check-apply-decide.ts` runs every rule of the duplicate decision and every posting shape (purchase, refund, income, points, points plus cash, each payment method, JPY and KWD amounts) as a table, with no database, before every build. `scripts/check-projection-replay.ts --pg=<url>` opens a read-only session (run it against a copy of production unless the owner asks for production itself): `--from-ledger` synthesises a record for every live ingest transaction, projects it and compares the money, and its exit code counts unexplained mismatches on rows with `prompt_version` 3.0 or later (the pre-A/B gate); `--records` re-projects the stored records and compares fingerprints with the transactions they produced. Run both after changing a projection or dedup rule, before bumping `APPLIER_VERSION`; the script's header says how each field is synthesised and which mismatches are explained. `scripts/check-apply-extraction.ts --disposable --db=<throwaway>` migrates a throwaway Postgres and runs every write branch against it in a few seconds, asserting the rows written and that no other table changed (the fixture list is in its header); the live Google place fixture runs only with `GOOGLE_MAPS_API_KEY` and `CHECK_APPLY_GOOGLE_PLACE_ID` in its environment. Run it after touching `src/ingest/apply/`, `records.ts` or `items-sql.ts`.

`check-ledger`'s `apply-row-has-record` fails for a transaction written by the server applier that no longer has a current valid record behind it. A soft-deleted row with no document left is not reported (a dedup apply moved its document to the survivor and a purge took the record). One owner action still reaches it: purging (`?hard=true`) the document whose record a row was built from while another document, with no record of its own, keeps the row live; the row's `document_unlinked` event shows the purge, and in the watch after the flip that hit is the owner's, not the applier's.

### The server writer in the worker (arm B, wave 1)

`src/ingest/worker.ts::extractRecordAndApply` runs an ingest whose writer is `server_apply`: decode, the Message-ID check before any spawn, the pHash neighbours, `runRecordExtraction`, T1, T2, then the points and FX passes, the SSE event, the batch and the lesson append. The steps are under "The run flow" in [`docs/server-writer.md`](docs/server-writer.md). Its runs carry `prompt_version` `4.1` (`4.0` before the uploader note, #289). None of the legacy guards (#125, #133, #134) is on this path: they check what an agent claims it wrote, and this agent writes nothing.

**What an ingest's end says.**

| `ingests.status` / `error` | Run | Meaning |
|---|---|---|
| `error` / `extraction record rejected: <path>: <rule> (+N more)` | `invalid_record` / `artefact_invalid` | still invalid after the repair rounds; stored as an `invalid` record |
| `error` / `extraction record missing: …` | `invalid_record` / `artefact_missing` | no record in stdout or the transcript; nothing stored, the stdout tail is on `agent_report` |
| `error` / the agent's error | `agent_error` / `timeout`, `auth`, … | the spawn failed. When a repair round's spawn failed, the invalid record is stored and `agent_report.repair_spawn_failed` names the class. |
| `error` / `apply failed: <code>…` | `failed` / `apply` | see the previous section |
| `dedup` / `duplicate: same Message-ID as an email already linked to a transaction` | `duplicate_skip` | the email is already in the ledger: linked, not read (no session, model or CLI on a run that stopped before the spawn) |
| `unsupported` / `statement recorded as evidence; …` | `recorded_only` | a statement is recorded, not booked |
| unchanged | `failed` / `fenced_out` | the run lost its ingest to a newer one; no `job.error` |

The log lines: `[claude] extract-record ingestId=… sessionId=… jsonl=…` at the spawn (tail that file as under "Live trace"); `[claude] extract-record repair round n/m ingestId=… sessionId=… errors=k` for each round, and `… repair round n failed …` when its spawn failed; `[ingest worker] ingest=… handed back no extraction record`; `[ingest worker] ingest=… FAILED:` for a failed first spawn (load-bearing, as on the legacy path, #194); `[ingest worker] ingest … is no longer this run's; the record was not stored`.

A crash or deploy between T1 and T2 leaves a valid, unapplied record and, after the boot recovery, an errored ingest; a retry reads the document again and the new record supersedes the old one (an apply-only retry needs the durable queue). The run's `agent_report` says where the record was found (`artefact_source`: `stdout` or `transcript`) and whether the message went on after it (`trailing_text`); the stdout tail is kept only when no valid record came back. After a successful apply the record's `lesson_proposal`, if any, is appended (best effort) to `lessons.proposed.md` (`PROMPT_LESSONS_PROPOSED`, default `/data/prompt-lessons/lessons.proposed.md`), the file the legacy agent appends to, in its line format.

**Reading a run's record:**

```sql
-- The run, its record, and what the apply decided (newest first).
SELECT r.writer, r.outcome, r.error_class, r.repair_rounds, r.agent_report,
       e.id AS record, e.status, e.origin, e.superseded_at, e.validation,
       r.apply_report->>'branch' AS branch, r.apply_report->'decision' AS decision
  FROM agent_runs r LEFT JOIN document_extractions e ON e.id = r.extraction_id
 WHERE r.ingest_id = $1 ORDER BY r.started_at DESC;

-- The reading itself (`result`, as validated; for an invalid record, as parsed) and the receipt text.
SELECT result, raw_text, input_meta FROM document_extractions WHERE id = $1;

-- A transaction's record: metadata.extraction names it, its items point at it.
SELECT metadata->'extraction' FROM transactions WHERE id = $1;
```

**Arm B's rows differ from arm A's on purpose.** The list (X1–X13, plus the tenders) is under "Expected differences from the legacy writer" in the design doc; the A/B adjudicates those as expected, not as regressions. One of them already reaches the `agent_sql` side: since d224b7b, which production runs, reconcile's `cardLast4` reads a typed `metadata.card_last4` first on every row, legacy rows included. That can only make reconcile more conservative (a card conflict suppresses a proposal without an identifier match and blocks auto-apply with one); a change in what reconcile proposes may come from it rather than from the writer. The rollout itself (sandbox check, A/B gates, flip, watch, rollback triggers) is under "Rollout".

**Stubs.** A stub upload (sandbox only) takes the path it names, whatever `EXTRACTION_WRITER` says: a `terminal` stub the legacy one (run writer `stub`), a `record` stub the server writer's (run writer `server_apply`, record origin `stub`, no model or CLI on the run). The one exception is a `follow_writer` stub, which carries both parts and takes the path the variable names, for rehearsing both arms of the A/B with one manifest. A record stub's child prints its record as the agent's final message, so the real parser, validator, repair round, T1 and applier run on it; it can also supply the email envelope, a pHash, a pause between T1 and T2, and a failing child for the repair round only (`repair_child`). See RECORD MODE in `src/ingest/stub-extractor.ts`.

### Uploader note (#289)

An upload can carry free text about the document from whoever uploads it: `-F note=…` on `POST /v1/ingest/batch` (one note for every file; `note[<filename>]` gives one file its own, replacing the batch note), or `{"note": …}` on `POST /v1/ingests/:id/retry`. It is stored on each ingest as `uploader_note` (born-dedup ones included) and echoed on every ingest the API returns. The rules (`UPLOADER_NOTE_MAX_CHARS` = 2000, trimmed, blank is none) live in `UploaderNote` (`src/schemas/v1/ingest.ts`); the multipart parsing (multer nests `note[x]` into an object; a `note[…]` naming no uploaded file, or `note` sent twice, is a 422) in `readUploadNotes` (`src/routes/ingest.ts`).

- **Retry.** No body keeps the retried ingest's note; a string replaces it for the new attempt; blank or `null` clears it. A non-empty note in the request also lets an `unsupported` ingest be retried (`isIngestRetryableWithNote`, reported as `retryable_with_note`): #199 refused those because the same bytes through the same pipeline end the same way, and a note changes the input. The problems inbox hides an `unsupported` row once a later ingest of its document ended `done`, `dedup` or `near_dup`, as it already did for `error` rows.
- **Prompt.** Only the record rendering (`server_apply`) shows the note: `renderUploaderNote` in `prompt-contract.ts` fences it between two lines carrying a random per-run name and states `UPLOADER_NOTE_RULES`, the one copy of the contract: the note may decide classification and intent (income or transfer, which payment two documents share, personal or business); amounts, dates, payee and items come only from the document; a contradiction is followed by the document, flagged `needs_review`, and reported in `audit.note` starting "Uploader note conflict:". The legacy rendering is frozen, so under `agent_sql` the note is stored and not shown (the worker logs `… has an uploader note; the legacy writer (agent_sql) does not show it`). Re-extract does not read it.
- **Checks in code.** `validate.ts` warns `uploader_note_amount_mismatch` (money) when the note states an amount (next to a currency sign, code or word, or written with two decimals: `noteAmounts`) and none is the booked total, and `uploader_note_conflict` when the agent reported one. The booked figures stay the document's either way.
- **Provenance.** `document_extractions.input_meta.uploader_note` is `{sha256, chars}` of the note the run was shown (null without one); `metadata.extraction.extraction_id` leads there from the transaction. The note is never interpolated into SQL anywhere: the API writes it as a bound value, and the record agent has no database.
