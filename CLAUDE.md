# Receipt Assistant: developer guide

This codebase is yours: what it’s for and how it’s built are your call, and you’ll keep building on it.

This file is for whoever is **developing** this repo (a person, or an AI in the checkout); the extraction agent never sees it. It holds the rules. Reference material is in `docs/`: read the matching file before changing that subsystem.

| Working on | Read |
|---|---|
| Tables, deletes, liveness, reconcile, `check-ledger`, the three layers, provenance, re-derive / refresh / re-extract, PATCH and posting rules, lock order, audit queries | [`docs/ledger.md`](docs/ledger.md) |
| Wish capture, place matching, the visit loop | [`docs/wishes.md`](docs/wishes.md) |
| Prompt constants, extraction records, the applier, the worker's server writer, end states, log lines, uploader note | [`docs/extraction-ops.md`](docs/extraction-ops.md); design [`docs/server-writer.md`](docs/server-writer.md) |
| Amounts, FX, points, `backfill-fx` | [`docs/money.md`](docs/money.md), [`docs/points-as-currency.md`](docs/points-as-currency.md) |
| Agent profiles, DB roles, Ask, `check-agent-sandbox`, `probe-cli` | [`docs/agent-sandbox.md`](docs/agent-sandbox.md) |
| Error responses, ids, cursors, ETags, idempotency, stored files | [`docs/http-errors.md`](docs/http-errors.md) |
| Transcripts, `agent_runs`, finding a run, live trace | [`docs/agent-runs.md`](docs/agent-runs.md) |
| `eval-dates`, A/B campaign, `eval-dedup`, stub extractor, manual verification | [`docs/testing.md`](docs/testing.md) |
| Sandbox stack, `sandbox-reset.sh` | [`docs/sandbox.md`](docs/sandbox.md) |
| Where data lives, OAuth and its history | [`docs/data-and-auth.md`](docs/data-and-auth.md) |

Code comments and docs cite sections as `CLAUDE.md, "<section>"`; one not found below (e.g. "Uploader note", "Run records", "Audit queries") is in that area's doc under the same name.

## Two audiences, two sets of files

The developer reads this file, `README.md` and `docs/`. The extraction agent reads `src/ingest/prompt.ts` and what it stitches (`prompt-contract.ts`, `document-read-prompt.ts`, `line-item-prompt.ts`, `items-sql.ts`, `brand-icon-prompt.ts`, the contract from `contract/v1.ts`), `src/ingest/lessons.md` and `reextract-prompt.ts`. The Ask agent reads `src/insights/ask.ts`.

- **A rule for an agent goes in its prompt, never in this file.** Changing what the extraction agent does is a prompt change; see "When to bump `PROMPT_VERSION`".
- **`CLAUDE.md` must not be in the runtime image.** Claude Code auto-loads a `CLAUDE.md` from its working directory, and both agents run with cwd `/app`: a copy costs about 18.7K input tokens on every turn of every extraction (#227). The `Dockerfile` does not copy it and `.dockerignore` keeps it out of the build context. `AGENTS.md` is a symlink to this file.

## Database schema

Postgres via Drizzle migrations in `drizzle/`; `src/schema/` is the source of truth. Double-entry: `documents` ↔ `document_links` ↔ `transactions` → `postings` (sum-to-zero by a deferred trigger) and `transaction_items`. A "receipt" is a document plus its linked transaction(s).

- `owned_items.cost_basis_minor` / `sale_proceeds_minor` are not in `AGENT_GRANTS`; extraction cannot write them.
- **Wishes:** bump `WISH_READ_PROMPT_VERSION` (`src/wish/reading.ts`) with any change to what the reading prompt asks for. After changing the place matcher, name rules or capture query, run `docker exec receipt-assistant-test npx tsx scripts/check-wish-match.ts` and add the case that prompted it. The `image_read` profile reads strangers' screenshots: keep it Read-only, no shell, no network.

### Delete semantics

Soft and hard delete exist on every layer; the user owns the call. A document cascade deletes only transactions for which it is the **last live evidence** and answers 200 with a `CascadeDeleteReport`. **`reconciled` transactions reject delete with 409**: the row is matched to a bank line. Every `hard_deleted` event carries `transaction_id`, `prior_status`, `prior_deleted_at`.

### What counts as a live transaction

**Live = `status IN ('posted','reconciled') AND deleted_at IS NULL`** (a soft delete leaves `status = 'posted'`). Ask "is this in the ledger" through the view `ledger_live_transactions` (`liveTransactions`, `src/db/live.ts`); read `transactions` only where deleted rows are wanted (restore, `include_deleted`, hard delete, audit).

- **Migration ordering:** the view is `SELECT t.*`, expanded at creation. A migration that **drops or retypes** a `transactions` column must `DROP VIEW` first and recreate it after; one that **adds** a column must re-run `CREATE OR REPLACE VIEW`.
- The agent's Message-ID pre-check still ignores liveness; fixing it is a prompt change (`PROMPT_VERSION` bump plus `eval-dedup --with-claude`).

### Reconcile proposals: apply, undo, stale

Apply is one DB transaction and undoable; a `reconciled` row always survives; undo never leaves a row with no live document and undoes chained applies newest first. `directionLateral` / `flowsDisagree` (`src/reconcile/dedup.ts`) are the one definition of money direction. `scripts/check-ledger.ts <postgres-url> [--verbose] [--allow=…]` is the read-only sweep; a gate on it allows `document-has-live-txn`, `txn-has-live-document`, `items-under-live-txn`.

## The three-layer data model (#80)

**A lower layer can always be re-run without destroying a higher one.** 1 Raw (the document file, `places.raw_response`, `place_snapshots`) → 2 Projection (payee, dates, items, `places.display_name_*`) → 3 User truth (`places.custom_name`, `transactions.narration`, owned-item cost/proceeds, any field the user PATCHed).

- Layer 3 on `transactions` (`src/projection/layer3.ts`): hard columns are never written by extraction, and `receipts_agent` has no UPDATE on them (except `version`, always `version + 1`). A PATCH of `payee` / `occurred_on` / `occurred_at` sets `metadata.user_edited.<field>`, after which re-extract keeps it.
- `places.custom_name` is never in re-derive's UPDATE list; **a new Layer 3 column on `places` must be added to the allowlist in `reDerivePlace`.** Changing projection rules bumps `PROJECTION_VERSION` in the same PR; run the admin batch endpoint after deploy.
- Re-extract bypasses `MAX_CLAUDE_CONCURRENCY`: run calls strictly one at a time, and key tooling on `outcome`, never a timestamp (#167).
- `metadata.extraction` stamps prompt version, git sha, model, source, time. `CLAUDE_MODEL` is pinned in both compose files; an override must be a full model id, never an alias such as `sonnet` (the stamp is the literal string).

### When to bump `PROMPT_VERSION`

Bump in the **same PR** as the prompt change; ingest and re-extract share it. **Yes:** a new self-check block, required field or reasoning flow; a new tool exposure (e.g. a new Bash command pattern). **No:** wording polish, typos, whitespace, log-only edits, reordering without semantic change. A flat string (`"3.3"`, `"3.3.1"`, `"4.0"`); bumping on every commit makes the re-extract eligibility filter useless.

- **The legacy rendering (`agent_sql`) is frozen.** `npm run build` runs `scripts/check-prompt-render.ts` against `scripts/prompt-render.golden.json`; a failure means production's text changed: take the change out. **Never update the golden to make it pass** (`--update-golden` is for retiring the legacy writer).
- Server writer: a change to the record rendering bumps `RECORD_PROMPT_VERSION`; a change to the record's zod shape bumps `EXTRACTION_CONTRACT_VERSION` with it; a change to a projection, dedup or catalog rule bumps `APPLIER_VERSION`. Values and history: `docs/extraction-ops.md`.

### Extraction records (`document_extractions`, wave 1)

Under `EXTRACTION_WRITER=server_apply` (production since 2026-11-19; the sandbox defaults to `agent_sql`) the agent writes no SQL and hands back one fenced record that the server validates, stores (immutable) and applies. **Set `EXTRACTION_REPAIR_ROUNDS=0` on any CLI where `probe-cli`'s gating checks fail.**

- **Dates are booked as printed.** A date the document does not print is never booked silently (the owner's rule).
- The misread-key attach exception lives only in `src/ingest/apply/`; `src/reconcile/` is shared with the legacy writer, so change `IDENTIFIER_KEYS`, `compareIdentifiers`, `flowsDisagree`, `cardLast4` there.
- The uploader note is never interpolated into SQL anywhere.
- Checks: `check-extraction-records.ts --disposable --db=<throwaway>` after touching the table or `records.ts`; `check-apply-extraction.ts --disposable --db=<throwaway>` after touching `src/ingest/apply/`, `records.ts` or `items-sql.ts`; `check-projection-replay.ts --pg=<url>` (read-only, **against a copy of production unless the owner asks for production itself**) after a projection or dedup change, before bumping `APPLIER_VERSION`.

### Editing a transaction through the API

Checked by `scripts/smoke-ledger-api-safety.ts` (sandbox or throwaway DB only).

- **`PATCH /v1/transactions/:id` merges `metadata`, never replaces it** (RFC 7396). PATCH bodies use `MetadataPatch`; do not put `Metadata` on a PATCH body (the web client sends `metadata: {}`).
- **When you add a server-side writer of `transactions.metadata`, add its key to `SERVER_OWNED_TX_METADATA_KEYS` in the same PR.**
- Posting mutations are refused (409) on a `reconciled` or soft-deleted transaction.

**Lock order: postings (in id order), then transaction head rows (in id order), then the document row.** One rule for every path that locks more than one of them. Keep new code on it: link through `linkDocumentIn`, and place any new lock in this order. A deadlock is a 409 `concurrent-update` with `Retry-After: 1`, never a 500; its fix is the lock order, not a retry loop.

## Money: minor units, exponents and base amounts

`src/ledger/money.ts` alone relates `amount_minor` (own currency, own minor unit: cents, whole yen, fils, points), `fx_rate` (multiplier to base minor units) and `amount_base_minor` (what every total sums).

- **`fx_rate` is not the published rate when decimals differ** (1 JPY = 0.0065 USD → 0.65); show people `fx_rates.rate`.
- **`toBaseMinor()` is the only native-to-base conversion. Do not write `amount * rate` anywhere else** (it booked ¥5,000 as 33 cents).
- **Sum `amount_base_minor`, label with the base currency**; sum `amount_minor` only within one currency. **No endpoint takes a `currency` parameter to relabel a sum.**
- Editing a date does not re-run FX; `scripts/backfill-fx.ts` does, inside the app container (`docker exec -i receipt-assistant npx tsx scripts/backfill-fx.ts …`), **always `--dry-run` first**. After deploying the exponent fix run `--exponent-mismatch` once.

## Agent sandbox: what the two agents can reach

Both agents read strangers' text, so what they can do is decided by what they are handed. `src/claude.ts` is the only spawn site; **widening a profile is always a visible edit to `AGENT_PROFILES`**; the child environment is an allowlist (`buildClaudeEnv`). **Re-run `check-agent-sandbox` and `probe-cli` with every CLI bump.**

### Database roles

Migration 0041 creates `receipts_agent` (exactly `AGENT_GRANTS`: per-column UPDATE, insert-only postings, no DELETE or DDL; the column lists make Layer 3 a server-side rule) and `receipts_ro` (SELECT only). Boot re-applies `src/db/agent-roles.ts`; the server's `DATABASE_URL` is in neither child's environment.

- To let the extraction agent do something new, **edit `AGENT_GRANTS` in the same change as the prompt**. A table neither agent may read goes in `RO_DENY_TABLES`.
- `❌ Agent DB role drift` or `❌ Agent DB login check` at boot: do not trust extraction until it is understood.
- `npx tsx scripts/check-agent-sandbox.ts [--db-only]` (sandbox only) after changing a profile, `AGENT_GRANTS`, the CLI, prompt SQL or the Ask schema digest, before deploying.

### What this does not bound

**The extraction agent is not confined.** It has an unrestricted shell as the server's Unix user, so a hostile receipt can log in to Postgres as the owner, read `/proc/<pid>/environ` (keys, OAuth token), rewrite `/app`, start another `claude`, call the credential-less HTTP API (which hard-deletes) and send out what it reads. Ask is confined by construction. Details: `docs/agent-sandbox.md`.

**Rotating the owner password.** `POSTGRES_PASSWORD` only applies when the data directory is first created, so change the role first, then the variable:

```bash
PW=$(openssl rand -hex 24)   # hex: it is pasted into a URL
docker exec receipts-postgres psql -U postgres -qc "ALTER ROLE postgres PASSWORD '$PW'"
echo "RECEIPTS_DB_OWNER_PASSWORD=$PW" >> .env
docker compose up -d receipt-assistant
```

## Known Pitfalls

0. **Never pass a prompt (or any payload) as a `claude` CLI *argument* — it must go on stdin.** Linux caps one `execve` argument at 131072 bytes (`spawn E2BIG`); the prompt is ~135 KB and growing. On 2026-07-28 every production ingest failed (#194). Keep the guard rails: `assertArgvSafe()` before every spawn; `runClaude` is the only spawn site and writes the prompt to stdin; `stdio[0]` stays `"pipe"` and the `child.stdin.on("error", …)` handler stays (else `EPIPE` crashes the worker). Never move `reextract-prompt.ts` back to argv.
1. **`--json-schema` degrades OCR accuracy** (4/10 dates wrong vs plain text: no reasoning space). The pipeline is one `claude -p` reasoning in plain text first. The wave-1 record is written *after* the reasoning with `--output-format text` and no schema (`NO_JSON_SCHEMA_RULE`); **do not "simplify" it into `--json-schema` or `--output-format json` without an A/B.** An A/B of the old two-phase flow must keep Phase 1's date `UNVERIFIED`. Dates remain the weakest field (#27); the Costco gas receipt is known-hard, not a regression.
2. **Handwritten amounts** are frequently missed or misread.
3. **Confidence self-assessment is unreliable**: never the sole quality gate.
4. **`npm run db:migrate` fails in the prod image** (`tsx` is dev-only): use `docker exec receipt-assistant npm run db:migrate:prod` (idempotent; boot auto-migrates anyway, #159).

## Schema editing workflow (OpenAPI contract)

Schemas are zod in `src/schemas/v1/`; each `src/routes/<resource>.ts` registers paths in its `registerXOpenApi`. **`openapi/openapi.json` is generated: never edit it by hand.** Edit the schema, register the route, write the handler, run `npm run openapi:generate`, and commit all four **in the same commit**. **Never inline a request/response `z.object()` in `src/routes/*.ts`.** `@asteasolutions/zod-to-openapi` is pinned to v7 (zod v3); bump both together in a dedicated PR.

## HTTP error contract

Every error leaves through `problemHandler` as `application/problem+json` with a `trace_id` (`docker logs receipt-assistant 2>&1 | grep trace_id=<id>`).

- **Throw, never format.** Throw an `HttpProblem`; never build an error body by hand or put `err.message` in one (it holds Drizzle's SQL), also inside a 200.
- A new UUID path or query parameter goes in `UUID_PATH_PARAMS` / `UUID_QUERY_PARAMS` only if the service takes nothing but a UUID.
- **Boolean query flags use `QueryBoolean`, never `z.coerce.boolean()`.**
- **ETags are never a constant**; extend `transactionEtag`, do not bump `version`.
- Files whose path is a database value are served only through `src/http/files.ts` (`resolveStoredFile`, `sendStoredFile`).
- `scripts/check-http-errors.ts --disposable --db=<throwaway>` after touching `src/http/`, `src/app.ts` or how a route fails; **never give it the ledger's URL.**

## Agent transcripts (session JSONL)

No observability stack: every `claude -p` run's transcript is `~/Developer/receipt-assistant-data/claude/projects/-app/<session-id>.jsonl` on the host (`/home/node/.claude/…` in the container; sandbox: `test-claude/`). `agent_runs` names each run's session. **Retention is pinned** by `cleanupPeriodDays: 36500` in the Dockerfile's managed settings: do not drop that line or "fix" it to `0` or an astronomical number. `receipt-assistant-data/langfuse-export/` is the only copy of pre-removal runs.

### Live trace: tail the JSONL

When something looks stuck: `docker logs receipt-assistant --since 5m 2>&1 | grep '\[claude\] extract' | tail -3` gives `sessionId=…`; `tail -f` that JSONL on the host. Pretty-printer and queries: `docs/agent-runs.md`.

## Testing and verification

No unit-test runner; checks are scripts with usage in their headers (`docs/testing.md`). Each real extraction in `eval-dates` costs about a million tokens.

- **`scripts/eval-dedup.ts` must never be pointed at production.** Run it after ANY change to prompt Phase 4a.0, the worker guards, `src/reconcile/*`, the dedup probes, pHash, the cascade delete, the applier's dedup or the worker's server-writer path. Don't run its claude cases while an `eval-dates` batch is draining.
- **The stub extractor is double-gated** (`EXTRACTOR_STUB_ALLOWED=1` + `{"__stub__":true}`): **never enable that env on the production compose.**

### Manual Verification Flow

**Point at the mini (production, `BASE=http://100.110.13.13:3000`); `localhost` is the dev box and the wrong DB.** `POST $BASE/v1/ingest/batch -F file=@…` → poll `GET /v1/batches/$BATCH` to `extracted|reconciled|failed` → `GET /v1/transactions/$TX`. Note text goes with `--form-string`, never `-F`. **Never trust a wrapper script's display; `/v1/transactions/:id` is ground truth.** Full recipe: `docs/testing.md`.

## Sandbox stack (`docker-compose.test.yml`)

API 3001, Postgres 5433, project `receipts-test`, image `receipt-assistant:sandbox`, data in `receipt-assistant-data/test-*`.

```bash
docker compose -f docker-compose.test.yml up -d --build
./scripts/sandbox-reset.sh      # empty ledger, no restart
```

- **`name:` is pinned.** Both files declare the same service names, so without it Compose treats the running production containers as stale instances of the sandbox's and removes them (#193).
- **The image tag is the sandbox's own**, or a sandbox build becomes what production's next `up` runs, migrations included.
- **No production path is mounted, not even read-only.**
- Both stacks share `.env`; in a worktree pass `--env-file ~/Developer/receipt-assistant/.env` and the `GIT_SHA`/`GIT_SHORT_SHA`/`GIT_BRANCH` build args (`docs/sandbox.md`). After rotating the token, recreate the sandbox.

The reset keeps only boot scaffolding:

| Kept | Written by |
|---|---|
| `users`, `workspaces`, `workspace_members`, `accounts`, `points_valuations` | `src/db/seed.ts` |
| `points_programmes` | `drizzle/0039_points_seed.sql` |

**A migration that seeds reference rows into a new table must add that table to `keep` in the script**; run `./scripts/check-sandbox-reset.sh` after adding a migration.

## Persistent data — three locations by category

`/data` ← `~/Documents/10_Projects/2026_Dev_ReceiptAssistant/data/uploads/` (iCloud, "Keep Downloaded"; receipt images); Postgres ← `~/Developer/receipt-assistant-data/postgres/`; `/home/node/.claude` ← `~/Developer/receipt-assistant-data/claude/` (transcripts, inert OAuth escape hatch). **Do not collapse them back into one.** `data/uploads/` is the only kept copy of the originals: never prune, rename or move it. (A document of the owner's projects has its original there and only a cache here; the rule stands all the same: `docs/data-and-auth.md`, "Originals kept outside".)

### Why three locations (the four failure modes)

Named volumes are not durable (the ledger was lost 2026-05-09); the repo is public (no runtime data in it); iCloud is hostile to Postgres; the notebook syncs, the code does not. Full account: `docs/data-and-auth.md`.

### Claude Code OAuth — long-lived setup-token (Era 6, 2026-10-08 onward)

Auth is a `claude setup-token` in `CLAUDE_CODE_OAUTH_TOKEN` (`.env`; personal-vault `anthropic/oauth-token`, shared with OpenClaw), not `/login` and not an API key. It is the sole auth gate, does not refresh, and expires ~2027-07-31.

**Rotation (do all five, or consumers drift):** on the mini run `claude setup-token`, then (1) update `.env` here and `docker compose up -d receipt-assistant`, (2) if the sandbox stack is up, `docker compose -f docker-compose.test.yml up -d`, (3) `openclaw models auth paste-token --provider anthropic --agent main`, (4) the same for `--agent autotrader`, (5) update the personal-vault record. Keep the value out of git. **Operate this via the `setup` skill.**

### Hard rules

- **`CLAUDE_CODE_OAUTH_TOKEN` must be a long-lived `claude setup-token`, never a short-lived access token.** The env var overrides the on-disk credentials file and disables self-refresh — fatal for a short-lived token (Era 1's 24h 401 cycle) but correct for a ~365-day setup-token (Era 6, current). It is the **sole** auth gate when set (a stale/garbage value hard-401s with no fallback), so rotate it before its ~2027-07-31 expiry.
- **Never bind-mount the host's `~/.claude/` or `~/.claude/.credentials.json`** into the container. The host/container collision is Era 2's bug. Use the dedicated `~/Developer/receipt-assistant-data/claude/`, which the host's native CLI never touches.
- **Never `rm -rf ~/Developer/receipt-assistant-data/`** — that's the postgres ledger + the OAuth session in one stroke. `docker compose down -v` is harmless (bind mounts are not Docker-managed) but the host directory is unforgiving.
- **Never periodically sync host Keychain → `receipt-assistant-data/claude/`.** Re-introduces rotation collisions; in-container auto-refresh is the intended mechanism.
- **Never move runtime data (postgres, claude) into this repo or into the outer iCloud notebook.** Repo placement risks a public-repo PII / credential leak; iCloud placement is incompatible with Postgres write semantics and risks credential exfil via sync. Only `data/uploads/` (user images) belongs in iCloud — postgres + claude stay in the sibling dir.
- **Recovery on 401 (Era 6):** the setup-token has expired or been revoked — mint a new one with `claude setup-token` on the mini, put it in `.env`, `docker compose up -d receipt-assistant`, and update the vault + OpenClaw (full steps under "Rotation" above). The `claude /login` escape-hatch only takes effect if you first **unset** `CLAUDE_CODE_OAUTH_TOKEN` (the env var wins over any on-disk `/login` session).

## GitHub Issues

**Every issue must follow the cross-repo label taxonomy** in `~/Documents/10_Projects/2026_Dev_ReceiptAssistant/CLAUDE.md` → "GitHub issue conventions" (body template, reference issues #25, #27, #28). Never only the legacy `bug` label. Minimum: one each of `kind/*` (`bug` · `feature` · `enhancement` · `docs` · `refactor` · `chore`), `priority/*` (`p0` · `p1` · `p2` · `p3`), `area/*` (`api` · `extraction` · `db` · `docker` · `ops`), `status/*` (`needs-triage` · `confirmed` · `in-progress` · `blocked`); **bugs also require** one `severity/*` (`critical` · `major` · `minor` · `trivial`). `gh label list` shows the set.
