# Sandbox stack (`docker-compose.test.yml`)

Moved out of `CLAUDE.md` on 2026-12-18 to keep that file small; the text and section names are unchanged, so a citation of the form `CLAUDE.md, "<section>"` resolves here. The never/always rules of this area are also summarised in `CLAUDE.md`.

A second copy of the app and its database, for evals, the dedup matrix and frontend test runs. API on 3001, Postgres on 5433.

```bash
docker compose -f docker-compose.test.yml up -d --build   # builds receipt-assistant:sandbox from this checkout
./scripts/sandbox-reset.sh                                # empty ledger, about a second, no restart
```

It shares no state with production. Everything the sandbox can write is its own:

| | Production | Sandbox |
|---|---|---|
| Compose project | `receipt-assistant` | `receipts-test` |
| Image | `receipt-assistant:local` | `receipt-assistant:sandbox` |
| Containers | `receipt-assistant`, `receipts-postgres` | `receipt-assistant-test`, `receipts-test-postgres` |
| Postgres data | `receipt-assistant-data/postgres/` | `receipt-assistant-data/test-postgres/` |
| `/data` | four mounts: uploads (iCloud), `brand-assets/`, `product-assets/`, `prompt-lessons/` | one directory, `receipt-assistant-data/test-uploads/`, holding all four |
| `/home/node/.claude` | `receipt-assistant-data/claude/` | `receipt-assistant-data/test-claude/` |

Three rules keep it that way; the compose file's header explains each.

- **`name:` is pinned.** Both files declare the same service names, so without it Compose treats the running production containers as stale instances of the sandbox's and removes them (#193).
- **The image tag is the sandbox's own.** A tag is a pointer. While both files said `receipt-assistant:local`, building the sandbox from a branch moved the tag production runs, and the next `docker compose up -d receipt-assistant` on production would have started that branch build and run its migrations against the real ledger.
- **No production path is mounted, not even read-only.** Every bind source in the sandbox file is a `test-*` directory. The sandbox used to mount production's Claude directory and `brand-assets/` read-write.

What the two stacks do share is the account behind the keys: `.env` gives both the same `CLAUDE_CODE_OAUTH_TOKEN`, Google Maps key and logo.dev keys, so sandbox agent runs spend the same subscription quota. Compose reads `.env` from the directory the compose file is in. A git worktree has none, so there the token renders empty and every real extraction fails on auth (stub uploads still work); pass `--env-file ~/Developer/receipt-assistant/.env`. After rotating the token, run `docker compose -f docker-compose.test.yml up -d` so the sandbox picks up the new value.

An image is stamped with the commit it was built from: `/version`, and `metadata.extraction.prompt_git_sha` on everything it writes. `scripts/generate-build-info.mjs` takes `GIT_SHA`, `GIT_SHORT_SHA` and `GIT_BRANCH` from its environment and otherwise asks the `.git` the `Dockerfile` copies. From the main checkout `.git` answers. In a git worktree it is a one-line pointer to a host path the builder cannot follow, so without the three the stamp says `unknown` and an eval run cannot be tied to its commit. Both compose files forward the three as build args (empty by default, which keeps the `.git` path), so build a worktree as:

```bash
GIT_SHA=$(git rev-parse HEAD) GIT_SHORT_SHA=$(git rev-parse --short HEAD) GIT_BRANCH=$(git branch --show-current) \
  docker compose -f docker-compose.test.yml --env-file ~/Developer/receipt-assistant/.env up -d --build
curl -s 127.0.0.1:3001/version   # gitSha is HEAD's
```

The stamp names a commit, not a working tree: uncommitted changes are built but not named, so commit before an eval build.

### What `scripts/sandbox-reset.sh` does

It clears every table in the `public` schema except boot scaffolding, in one transaction, and moves everything under `test-uploads/` to the Trash. The table list comes from the catalog at run time, so a table added by a later migration is cleared without editing the script.

Scaffolding is what a boot leaves in an empty database. The app creates it only at boot, so clearing it would break the running stack:

| Kept | Written by |
|---|---|
| `users`, `workspaces`, `workspace_members`, `accounts`, `points_valuations` | `src/db/seed.ts`, which does nothing once the seed workspace exists |
| `points_programmes` | `drizzle/0039_points_seed.sql`; a migration never runs twice |

Rows of any other workspace or user are deleted from those tables too. **A migration that seeds reference rows into a new table must add that table to `keep` in the script**, or the reset will empty it and nothing will put the rows back. `./scripts/check-sandbox-reset.sh` catches a list that has fallen behind: it boots an empty throwaway Postgres (migrations, then seed), runs the reset, and fails if the reset changed anything or kept a table the boot left empty. Run it after adding a migration. It starts and removes its own container; neither stack has to be up.

Three limits.

- **Scaffolding is kept, not restored.** Seeded rows carry no marker, so the reset cannot tell them from later ones. In the seed workspace, accounts and valuations that a test or an agent added survive, and so does any edit to a seeded row (the extraction agent adds a points account the first time it sees a programme; a frontend test may rename or delete `Credit Card`, which the extraction prompt looks up by name). `points_programmes` has no workspace column, so every row in it survives; `scripts/smoke-points.ts` adds two. The summary line prints the counts. The script's header has the rebuild recipe for a factory-fresh database.
- **It does not wait for extractions in flight.** It warns when it sees queued or processing ingests, and an agent still running will write rows after the reset.
- **It is meant for a quiet stack.** On a busy one it is still all-or-nothing: two resets started together run one after the other, and a reset that cannot get every table within 30 s exits 3 with nothing cleared. A request that is mid-flight when its rows vanish fails (a 404, a foreign-key error, sometimes a deadlock error).

It refuses to run against production three ways: the container name `receipts-postgres`, the compose project `receipt-assistant`, and any container or data directory that is a production path, whatever it is spelled like (compared by inode, so letter case and symlinks do not get past it). The data directory must also be named `test-*`; everything in it goes to the Trash.
