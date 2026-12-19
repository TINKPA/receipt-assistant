# Testing and verification: evals, dedup matrix, manual verification

Moved out of `CLAUDE.md` on 2026-12-18 to keep that file small; the text and section names are unchanged, so a citation of the form `CLAUDE.md, "<section>"` resolves here. The never/always rules of this area are also summarised in `CLAUDE.md`.

### Accuracy eval — `scripts/eval-dates.ts`

Uploads a manifest of real documents to the sandbox, waits for extraction, and scores date, total, payee, classification, flow and currency per document, with the model, turns and tokens of each run. It defaults to the sandbox and refuses any stack whose container lacks `EXTRACTOR_STUB_ALLOWED=1` (or a base on port 3000) without `--allow-production`, and any with `MAX_CLAUDE_CONCURRENCY` other than 1 without `--allow-concurrency`; the model, writer and concurrency it read off the container go on the report. With `--reset` it waits for the sandbox to go idle and empties it before every trial (a copy of a document the ledger already holds is attached as a near-duplicate, not extracted). The report is rewritten after every trial, so a trial that fails or is interrupted keeps the ones before it. Corpus C1 is `scripts/eval-dates.fixtures.json`; private corpora live outside the repo. Every real extraction costs about a million tokens of quota. Usage, manifest format and scoring: `scripts/eval-dates.md`.

```bash
npm run eval:dates -- --dry-run            # resolve and copy only; no upload
npm run eval:dates -- --reset --limit=6    # the six-fixture sanity set
```

The wave-1 A/B is run with `scripts/ab-campaign.ts` (unattended, sandbox only, resumable: one unit per trial and arm with the container recreated for the arm's writer, `eval-dates --dump`, `check-ledger` and `--records` per unit, plus the `eval-dedup`, `check-apply-extraction` and re-extract steps; it stops and voids the trial pair on a quota, overload, auth or rate-limit failure) and judged with `scripts/diff-arms.ts` (the gates G1-G9, pending until every planned unit has run, and a private adjudication worksheet whose answers are cleared when the values they judged change). Recipe, outputs and the no-model rehearsal: `scripts/ab-campaign.md`.

### Dedup regression matrix — `scripts/eval-dedup.ts`

The dedup system (#134/#135) has a dedicated regression harness that
must never be pointed at production. Run it after ANY change to
`src/ingest/prompt.ts` Phase 4a.0, the worker guards, `src/reconcile/*`,
the dedup probes, the pHash code, the document cascade delete (it
meets apply and undo in cases `cd` and `cs`), the server applier's
dedup (`src/ingest/apply/candidates.ts`, `decide.ts`) or the worker's
server-writer path:

```bash
# sandbox up + reset first:
#   docker compose -p receipts-test -f docker-compose.test.yml up -d --build
#   ./scripts/sandbox-reset.sh
# on the mini (the sandbox listens on 127.0.0.1; from elsewhere, ssh -L both ports)
npx tsx scripts/eval-dedup.ts --base=http://localhost:3001 \
  --pg=postgresql://postgres:postgres@localhost:5433/receipts --with-claude
```

Stub cases are deterministic and take about a minute: `g1-g4` worker
guards, and the reconcile engine's rules — `r1-r3` (identifier match,
card conflict, idempotent re-run), `rf` (refund vs purchase), `sd`
(soft-deleted survivor, re-upload after delete), `l1` (the same bytes
in four requests at once), `rc` (recurring equal-price charges), `ib`
(in-batch identifier rules), `nd` (agent verdict respected), `pp` (one
proposal per pair), `cl` (survivor must be live at apply), `un`
(undo), `rd` (a reconciled row survives), `ch` (chained applies are
undone newest first), `cd` (apply, cascade-delete the moved document,
undo: refused with `no_live_document`), `cs` (apply, cascade-delete the
survivor's own document, undo: refused with `survivor_no_live_document`).
Every seed carries a per-run nonce in
its payee and its amount, so they need no reset and can be pointed at
any throwaway server started with `EXTRACTOR_STUB_ALLOWED=1`, not only
the sandbox. "Removed" in this harness means soft-deleted: `deleted_at`
set, status still `posted`.

`--writer=agent_sql|server_apply` tells the harness the server's
`EXTRACTION_WRITER` (it cannot read it over HTTP; default `agent_sql`).
Stubs take their own path whatever the server says, so the reconcile
cases (legacy seeds) and the applier cases below run under both. Under
`server_apply` the worker guards are not on the agent's path, so `g1`,
`g3` and `g4` run as record variants (a record that is repaired, and one
still invalid after its round; no record at all; a record whose only
match is a soft-deleted row) and `g2` is skipped, saying why: 19 of the
20 stub cases then run. The Claude cases also check that their runs
carry the writer the harness was told.

The applier cases `a1-a9` (`docs/server-writer.md`, "Checks") upload record stubs: `a1`
identifier attach, `a2` identifier conflict → `distinct`, `a3` no
identifier → `uncertain` and flagged, `a4` refund with `refund_of`, `a5`
attach by card + minute + line totals, `a6` pHash neighbour with other
identifiers → `distinct`, `a7` Message-ID → `dedup` before any spawn,
`a8` three copies in one batch → one transaction, three rounds, `a9`
one order number on two money events (a second partial refund of
another amount, a second invoice with another invoice number) → each
booked and flagged, never attached. Run
`a8` with `MAX_CLAUDE_CONCURRENCY=3` too: the copies are then in flight
together (the case prints how many), and the workspace apply lock is
what keeps it at one transaction; without the lock it fails 0/3.

`--with-claude` adds the agent decision-tree branches (`b2` attach,
`b3` distinct-despite-pHash, `b4` flag+review round-trip) and the
same-batch `race` case (~15 min total); those do need a reset sandbox.
Their receipts are real documents, so they are named in a private
manifest outside the repository (`--claude-manifest`, default
`~/Developer/receipt-assistant-data/eval/dedup-claude.manifest.json`;
the script's header says what each file must be), and the cases find
their rows by ingest and document, never by a merchant name.
`--only=<cases>` selects cases (a name that matches none is an error),
`--repeat=<n> --reset-between` runs them n times on a reset sandbox
each round (the A/B's `race` ×3), and `--json=<file>` writes the
results for `scripts/ab-campaign.ts`.
The in-batch pass no longer removes a row on date + payee + amount
alone, so `race` only converges on its second path when both
extractions wrote the same identifier. That path has not been re-run
since the change. Under `server_apply` the applier decides the second
copy under the apply lock; when its reading differs from the first in
one character of one identifier and agrees on the hard tuple and two
other keys, one of them the approval code or payment id, it attaches
(`hard_tuple_misread`) and flags the target, so `race` still expects one
live transaction.

The stub extractor is double-gated (`EXTRACTOR_STUB_ALLOWED=1`,
test compose only + `{"__stub__":true}` file magic) — never enable
that env on the production compose. Its `child` mode runs a fake agent
process through the same supervisor as `claude -p` (own process group,
group kill on timeout, a grandchild that outlives it, and one in a
session of its own as the CLI's Bash tool runs commands), for testing the
timeout and slot-release path without a real run. Its record mode
(`"record"` instead of `"terminal"`) stands in for the server writer's
agent: that child prints the record, and a `repair_record` on `--resume`;
see the header of `src/ingest/stub-extractor.ts`. A `follow_writer` stub
carries both parts and takes the path `EXTRACTION_WRITER` names, and a
failing child can print the CLI's words for an outage (`child.fail_as`:
`quota`, `overloaded`, `auth`); both exist to rehearse the A/B campaign
runner without a model. Don't run the claude cases while
an `eval-dates` batch is draining: both share the worker queue and
the auth pool, and harness poll timeouts will fire while queued.

### Manual Verification Flow

No verify script. Three curl calls are the contract. The pre-v1
`POST /receipt` → `GET /jobs/:id` → `GET /receipt/:id` recipe that used
to live here is **gone** — `src/app.ts` mounts only `/v1/*`, so those
three paths 404. Point at the **mini** (production); `localhost` is the
dev box and lands in the wrong DB.

```bash
BASE=http://100.110.13.13:3000

# 1. Upload
BATCH=$(curl -sS -X POST "$BASE/v1/ingest/batch" \
  -F "file=@/path/to/receipt.jpeg" | jq -r .batchId)

# 2. Poll until the batch reaches a terminal state
until [[ "$(curl -sS "$BASE/v1/batches/$BATCH" | jq -r .status)" \
         =~ ^(extracted|reconciled|failed)$ ]]; do sleep 3; done
curl -sS "$BASE/v1/batches/$BATCH" | jq '.items[] | {id,status,error,produced}'

# 3. Inspect the transaction (the data of record — payee/date/total/
#    postings/items are all here)
TX=$(curl -sS "$BASE/v1/batches/$BATCH" | jq -r '.items[0].produced.transaction_ids[0]')
curl -sS "$BASE/v1/transactions/$TX" | jq .
```

With an uploader note (#289), context the extractor may use for what the
money was, never for amounts or dates. Use `--form-string` for note text
(`-F` reads a leading `@` or `<` as a file):

```bash
# One note for every file in the batch
curl -sS -X POST "$BASE/v1/ingest/batch" \
  -F "file=@/path/to/payment-notification.eml" \
  --form-string "note=employer relocation reimbursement paid to me" | jq .

# Per-file notes in a multi-file upload (replaces the batch note for that file)
curl -sS -X POST "$BASE/v1/ingest/batch" \
  -F "file=@/path/to/paypal.eml" -F "file=@/path/to/uber.eml" \
  --form-string "note[paypal.eml]=same payment as the Uber receipt uploaded alongside" | jq .

# The note each ingest carries
curl -sS "$BASE/v1/batches/$BATCH" | jq '.items[] | {id,status,uploader_note}'

# Retry a rejected (unsupported) or failed ingest with the missing context;
# poll the batch it returns. No body keeps the old note; "note": null clears it.
curl -sS -X POST "$BASE/v1/ingests/$INGEST/retry" \
  -H 'Content-Type: application/json' \
  -d '{"note":"employer relocation reimbursement paid to me"}' | jq '{batch_id, ingest: .ingest | {id,status,uploader_note}}'

# What the run was shown, and any note warnings
#   SELECT input_meta->'uploader_note', validation->'warnings' FROM document_extractions WHERE ingest_id = '<new ingest>';
```

For what the agent did, read its session JSONL (see "Agent
transcripts" above). Never trust a wrapper script's display —
go to `/v1/transactions/:id` for ground truth. (Earlier
`verify-receipt.sh` printed all-None while the DB had correct data;
deleted to avoid that trap.)

Re-extract is a single synchronous call — it bypasses
`MAX_CLAUDE_CONCURRENCY`, so run these strictly one at a time:

```bash
curl -sS --max-time 1000 -X POST "$BASE/v1/documents/$DOC/re-extract" | jq .
# PASS: changed_keys contains "metadata_extraction".
```

### Why API over UI

- **Scriptable**: can diff outputs, run assertions, batch-verify
- **Cross-reference**: compare the session JSONL with the app API
  result in a single command pipeline
- **CI-ready**: verification scripts can hit the API directly
- **No context switching**: stay in terminal, no browser navigation
