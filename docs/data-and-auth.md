# Persistent data and Claude Code auth

Moved out of `CLAUDE.md` on 2026-12-18 to keep that file small; the text and section names are unchanged, so a citation of the form `CLAUDE.md, "<section>"` resolves here. The never/always rules of this area are also summarised in `CLAUDE.md`.

The hard rules for this area stay in `CLAUDE.md` ("Hard rules").

## Persistent data — three locations by category

App state is split across three host locations by data type. Each location is chosen to defeat a specific failure mode; do not collapse them back into one.

| Container path | Host bind | Category | Why this location |
|---|---|---|---|
| `/data` | `~/Documents/10_Projects/2026_Dev_ReceiptAssistant/data/uploads/` | User content (receipt images, PII) | Outer project lives in iCloud, so the user's own receipt corpus syncs across their Macs. Pin via Finder → "Keep Downloaded" if Optimize Mac Storage is on. |
| `/var/lib/postgresql/data` | `~/Developer/receipt-assistant-data/postgres/` | Runtime state (DB binary) | Sibling dir outside any git repo and outside iCloud. Postgres binary contains extracted PII; this repo is public on GitHub. iCloud + Postgres fsync is hostile. Sibling is the right side of both lines. |
| `/home/node/.claude` | `~/Developer/receipt-assistant-data/claude/` | Runtime state (OAuth credentials — now an inert escape-hatch; live auth is the `CLAUDE_CODE_OAUTH_TOKEN` setup-token, see below) + every agent session transcript (`projects/-app/*.jsonl`, the only trace store) | Same reason: `.credentials.json` is sensitive and transcripts carry receipt PII; keep both far from `git add -f` and never on iCloud. |

`docker-compose.yml` uses absolute `${HOME}/...` paths so they resolve identically for any local user. Originals of all uploaded receipts also live in `~/Desktop/RECEIPT/`, which remains the human-curated source of truth.

The sandbox stack mounts none of these. It has its own `test-postgres/`, `test-uploads/` and `test-claude/` beside them in `~/Developer/receipt-assistant-data/`; see "Sandbox stack".

### Originals kept outside

A document that belongs to one of the owner's projects or areas has its original there (or in the Vault, when two or more need it), whatever its form; the file under `uploads/` is then only a cache. `src/http/original.ts` asks a read-only service on the host's loopback for the original (`MAIL_ORIGINALS_URL`, `MAIL_ORIGINALS_TOKEN` in `.env`; both empty = off; never set for the sandbox). The names say "mail" because it began with mail.

| Document | Key | Asked for |
|---|---|---|
| Email | Message-ID, `GET /mail/<id>` | Always |
| Scan, photo, PDF, saved page | `documents.sha256`, `GET /file/<sha256>` | When a linked transaction names it in `metadata.file_originals`, or the stored file is gone |

- A transaction records its unit in `metadata.orbit_unit` and each original in `metadata.mail_originals` (`[{message_id, path}]`) or `metadata.file_originals` (`[{sha256, path}]`), set by a client PATCH. The key finds the file; `path` is for people and goes stale when a unit is renamed or archived.
- `/content` and `/rendered` show the original when there is one, else the stored file. Service down or still hashing: the stored file; no stored file either: 503 `mail-original-unavailable` / `file-original-unavailable`. `X-Document-Source: original|stored` on `/content` says which was sent.
- Re-extract and ingest retry need a file, so they put a deleted cache back first.
- A document with no project has no original elsewhere: its stored file **is** the original. Never delete a stored file without checking that the service returns that key, and never without the owner's yes.
- Check: `npx tsx scripts/check-original.ts`.

### Why three locations (the four failure modes)

1. **OrbStack / Docker named volumes are not durable.** Lost the entire ledger on 2026-05-09 to a stack-wide volume wipe (every named volume in this project recreated at the same instant — signature of `docker compose down -v` or OrbStack reset). Recovery from Time Machine was impossible: OrbStack sets `com.apple.metadata:com_apple_backup_excludeItem` on its 8 TB sparse `data.img.raw`, so TM has never backed it up. Only the raw images in `~/Desktop/RECEIPT/` survived. → Move durable data out of Docker-managed storage entirely.

2. **This repo is public on GitHub.** A `data/` directory inside the repo with real receipt content or OAuth credentials would be one `.gitignore` mishap or `git add -f` away from leaking PII / secrets. → Postgres data and OAuth credentials live in a **sibling** dir (`~/Developer/receipt-assistant-data/`), not in any git tree at all. The `data/` directory in this repo is reserved for code-asset datasets (test fixtures, golden eval sets) — gitignored via `/data/` but conceptually it's where intentional dataset additions go.

3. **`~/Documents/` is iCloud-synced.** Postgres data files plus iCloud's continuous block-level reupload + revisioning is a hostile combination (constant churn, fsync semantics, possible truncation races). → Postgres lives outside iCloud. **User receipt images, however, intentionally live in iCloud** because the user wants their personal receipt corpus to sync across Macs; this is fine for static image files but requires "Keep Downloaded" pinning if Optimize Storage might evict them under the bind-mount.

4. **The outer project notebook lives in iCloud** (`~/Documents/10_Projects/2026_Dev_ReceiptAssistant/`, with `~/Developer/2026_Dev_ReceiptAssistant/` as a symlink back) because top-level docs (PLAN, CLAUDE.md, lab notes) are the kind of writing that should sync. The three code repos under `code/` are symlinks to `~/Developer/<repo>/` so the codebase itself stays off iCloud.

Bind mounts move the failure boundary: a container or volume reset no longer touches the host filesystem. The data only goes away if *you* `rm -rf` the bind path explicitly.

### Claude Code OAuth — long-lived setup-token (Era 6, 2026-10-08 onward)

Auth is a **long-lived `claude setup-token`** supplied via the `CLAUDE_CODE_OAUTH_TOKEN` env var (read from `.env`), **not** an interactive `/login` session and **not** an API key (the child's environment is an allowlist built in `src/claude.ts::buildClaudeEnv`: `CLAUDE_CODE_OAUTH_TOKEN` is on it and `ANTHROPIC_API_KEY` is not, which is what forces subscription auth). The token is the SSOT-stored `anthropic/oauth-token` in personal-vault — a setup-token on the Max-subscription quota, ~365-day TTL, fp `632c964f037d` — **the same token OpenClaw (agents `main` + `autotrader`) already runs on**. One line in `.env`:

```
CLAUDE_CODE_OAUTH_TOKEN=<setup-token from personal-vault anthropic/oauth-token>
```

Why this replaced the per-container `/login` session (Era 5): that session self-refreshed its access+refresh tokens in-container, but the refresh token still lapsed or got server-invalidated periodically and failed **silently** with *"OAuth session expired and could not be refreshed"* (8 incidents Aug–Sep 2026) — the daily receipt cron would then surface a confusing shell-level failure while nothing got ingested. A setup-token is purpose-built for unattended use: one value, valid ~1 year, no refresh dance.

**Precedence — verified 2026-10-08:** when `CLAUDE_CODE_OAUTH_TOKEN` is set it is the **sole** auth gate. Proof: a garbage value `401`s (`OAuth access token is invalid`) even though the mounted `~/Developer/receipt-assistant-data/claude/.credentials.json` is still valid. So the bind mount is now only an **inert escape-hatch** — it is *not* a live fallback. The deliberate trade: self-refresh is off, so the token must be **rotated before its ~2027-07-31 expiry** or extraction hard-`401`s.

**Rotation (do all five, or consumers drift):** on the mini run `claude setup-token`, then (1) update `.env` here and `docker compose up -d receipt-assistant`, (2) if the sandbox stack is up, `docker compose -f docker-compose.test.yml up -d`, because it reads the same `.env` and keeps the old token until its container is recreated, (3) `openclaw models auth paste-token --provider anthropic --agent main`, (4) the same for `--agent autotrader`, (5) update the personal-vault `anthropic/oauth-token` record. Keep the value out of git — it lives only in `.env` (gitignored) and the vault.

**Operate this via the `setup` skill** — first-time bootstrap, 401 diagnosis, recovery procedures all live there.

### What earlier auth setups taught us

The current setup is Era 6. Five approaches failed before it, and the hard rules below are what each cost us.

| Era | When | Approach | How it failed |
|---|---|---|---|
| 1 | before 2026-04-19 | `CLAUDE_CODE_OAUTH_TOKEN` holding a short-lived *access* token | The env var disables refresh: 401 every 24 h |
| 2 | 2026-04-19 → 04-20 | Host `~/.claude/.credentials.json` bind-mounted | Host CLI rotated the shared refresh token: 401 every few hours |
| 3 | 2026-04-20 → 05-09 | Docker named volume | Wiped with every other volume on 2026-05-09 |
| 4 | 2026-05-09 → 05-11 | Bind mount inside the iCloud project notebook | Runtime state mixed into synced docs |
| 5 | 2026-05-11 → 10-08 | Bind mount at `~/Developer/receipt-assistant-data/claude/` with in-container `/login` | Refresh token lapsed silently, 8 times in Aug–Sep 2026 |
