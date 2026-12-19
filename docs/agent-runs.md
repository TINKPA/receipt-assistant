# Agent transcripts (session JSONL) and run records

Moved out of `CLAUDE.md` on 2026-12-18 to keep that file small; the text and section names are unchanged, so a citation of the form `CLAUDE.md, "<section>"` resolves here. The never/always rules of this area are also summarised in `CLAUDE.md`.

There is no observability stack. Langfuse was removed; it only ever re-read the file below and truncated each field to 2–5K characters. Claude Code writes the full transcript of every `claude -p` run itself — prompt, thinking, every tool call and result, per-turn `usage` — to:

```
container: /home/node/.claude/projects/-app/<session-id>.jsonl
host:      ~/Developer/receipt-assistant-data/claude/projects/-app/<session-id>.jsonl
```

`src/session-transcript.ts::getSessionJsonlPath` is the one place that path is computed.

**Retention is pinned in the image, not by default.** The CLI deletes transcripts older than `cleanupPeriodDays` (default 30). The Dockerfile writes `/etc/claude-code/managed-settings.json` with `cleanupPeriodDays: 36500` — intended as permanent; the CLI has no "never" value. Managed settings outrank every other scope. Do not drop that line, and do not "fix" it to `0` (fails validation) or to an astronomical number (the sweep's `now − N days` cutoff leaves the JS Date range past ~1e8 days). Runs made on the host (e.g. `scripts/smoke-v1-ingest.ts`) land in the host's own `~/.claude/projects/` under the host's retention, not here.

Pre-removal history: every Langfuse trace (May–Oct 2026, 1300 traces / 21,826 observations, fields truncated) is exported to `~/Developer/receipt-assistant-data/langfuse-export/{traces,observations}.jsonl`. It is the only copy of runs older than the 30-day window that had already been swept.

Sandbox runs (`docker-compose.test.yml`) are kept apart, in `~/Developer/receipt-assistant-data/test-claude/projects/-app/`; everything below works the same with `test-claude` in the path and `receipt-assistant-test` as the container. Until that directory existed the sandbox mounted production's, so the production directory also holds older sandbox sessions. They can be told apart by the ingest id in the prompt: nothing deletes `ingests` rows, so an id production's table does not have came from the sandbox.

### Run records (`agent_runs`)

Every ingest and re-extract run has a row in `agent_runs` (migration 0042, `src/ingest/runs.ts`), written by the server, never by the agent:

- **Before the spawn** the worker inserts it `running`, in the same transaction that moves the ingest to `processing` and sets `ingests.current_run_id`, with a session id it minted. A run that dies at once (auth, spawn) still has its row and its transcript name.
- **After the exit** it becomes `finished` with `outcome` (`written`, `attached`, `unsupported`, `duplicate_skip`, `no_change`, `agent_error`, `failed`), `error_class` (`auth`, `quota`, `overloaded`, `timeout`, `spawn`, `crash`, `agent_reported`, `guard`, `no_closeout`, `apply`), the exit code or signal, and what `src/session-transcript.ts::summarizeSession` reads from the transcript: turns, tool calls, the three input buckets, output, and `model_observed`. The run is finished before the ingest's SSE event goes out.
- **At boot** every run still `running` becomes `abandoned` / `interrupted`, in the same transaction that errors the ingests of abandoned batches, and the boot log line `[ingest worker] boot recovery: …` gives the counts.
- **Timeouts** kill the agent's whole process group (`src/claude.ts::runSupervised`: SIGTERM, then SIGKILL after 15 s), and the worker's slot is released only after the child has closed, so the next extraction never overlaps a dying one. The CLI (2.1.251) runs every Bash tool command in a session of its own, outside that group, so on a timeout the server first reads which groups the CLI's descendants are in and signals those too, and SIGKILLs any of them still alive when the pipes close. After a **normal** exit only the CLI's own group is killed: a tool command the agent left running in the background is no longer the CLI's child by then and is not reached. If something outside the group holds the CLI's pipes after it exits, they are abandoned 15 s later and the exit code stands (it is not turned into a timeout). In the container node is PID 1, so stopping it ends every group; a server killed outside a container leaves its current agent group running.

`writer` names what wrote the ledger: `agent_sql` (the agent, through psql), `server_apply` (the server applier, from the agent's record or a record stub's) or `stub` (a legacy sandbox stub); `EXTRACTION_WRITER` is read per run. The server writer's runs carry `prompt_version` `4.1` (`4.0` before #289), also end `recorded_only`, `invalid_record` or `reapplied`, with the classes `fenced_out`, `artefact_missing` and `artefact_invalid`, and store `repair_rounds`, `extraction_id` and `apply_report` (see "The server writer in the worker"). `scripts/check-ledger.ts` checks that no ended run leaves its ingest open (`run-without-terminal-ingest`).

### Finding a run

```sql
-- Ingest → run(s), newest first; session_id names the transcript.
SELECT id, status, outcome, error_class, session_id, model_observed, turns,
       input_tokens + cache_read_tokens + cache_creation_tokens AS billed_input, output_tokens
  FROM agent_runs WHERE ingest_id = $1 ORDER BY started_at DESC;
```

```bash
T=~/Developer/receipt-assistant-data/claude/projects/-app

# Runs from before agent_runs (migration 0042) have no row: the prompt
# carries the ingest id and the document/transaction ids, so grep finds
# them (docker logs rotate).
grep -l "$INGEST_ID" $T/*.jsonl

# Turns, billed input (fresh + cache read + cache write) and output tokens,
# deduplicated by message.id — the same parser that fills agent_runs.
npm run measure:turns -- --session=<id|path>
npm run measure:turns -- --dir=$T --last=20 --kind=ingest
```

### Live trace: tail the JSONL while the extractor is running

The transcript is written in real time, so a hung, timed-out or crashed extraction is fully inspectable while it happens. **This is the right tool when something looks stuck.**

`src/ingest/extractor.ts` (both `defaultClaudeExtractor` and `defaultClaudeReExtractor`) logs the live transcript path to stdout the instant it spawns the subprocess. Grep `docker logs` for the spawn line, then `tail -f` the JSONL on the host — it's bind-mounted, so no `docker exec` needed and the file is being written in real time by the in-container `claude` CLI:

```bash
# 1. Find the spawn line for the most recent extraction (or grep by ingestId).
docker logs receipt-assistant --since 5m 2>&1 | grep '\[claude\] extract' | tail -3
# → [claude] extract ingestId=<id> sessionId=<uuid> jsonl=/home/node/.claude/projects/-app/<uuid>.jsonl

# 2. Translate the container path to the host bind-mount and tail it.
#    /home/node/.claude/  ←→  ~/Developer/receipt-assistant-data/claude/
SID=<uuid-from-spawn-line>
tail -f ~/Developer/receipt-assistant-data/claude/projects/-app/$SID.jsonl

# 3. To pretty-print as the agent runs (one event per line, type + tool + short payload):
tail -f ~/Developer/receipt-assistant-data/claude/projects/-app/$SID.jsonl \
  | python3 -c "
import json, sys
for line in sys.stdin:
    e = json.loads(line)
    t = e.get('type')
    if t == 'assistant':
        for b in e.get('message', {}).get('content', []) or []:
            if b.get('type') == 'tool_use':
                cmd = b.get('input', {}).get('command') or b.get('input', {}).get('file_path') or ''
                print(f'  tool: {b[\"name\"]:>10}  {str(cmd)[:120]}')
            elif b.get('type') == 'thinking' and b.get('thinking'):
                print(f'  think: {b[\"thinking\"][:140]}')
            elif b.get('type') == 'text' and b.get('text'):
                print(f'  text : {b[\"text\"][:140]}')
    elif t == 'user':
        c = e.get('message', {}).get('content', [])
        if isinstance(c, list):
            for b in c:
                if b.get('type') == 'tool_result':
                    inner = b.get('content', '')
                    if isinstance(inner, list):
                        inner = ' '.join(x.get('text','') for x in inner if x.get('type')=='text')
                    print(f'  result: {str(inner)[:120]}')
"
```
