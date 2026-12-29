# ccRecall Claude Code Hooks

Hook scripts that let Claude Code's lifecycle events trigger ccRecall actions.

> **TL;DR — skip the manual JSON.** Run `ccmem install-hooks` and you're done. The command auto-detects `HOOKS_DIR`, merges into `~/.claude/settings.json` without touching your other hooks, and backs up the original. The rest of this README is for people who want to edit the JSON themselves or troubleshoot a specific issue.

## Prerequisites

1. ccRecall installed globally — `npm install -g @tznthou/ccrecall` (or `yarn global add`).

   Avoid `pnpm add -g`. Starting with pnpm 10, global installs don't run the
   build scripts of dependencies by default (pnpm 12 prompts once in an
   interactive terminal, yet still skips them unless you allow it). As a
   result, better-sqlite3, the database module ccRecall depends on, is never
   compiled, and the daemon can't open its database. Because the install
   itself finishes without errors, it looks like it succeeded.

2. ccRecall daemon running on `127.0.0.1:7749` (or your `CCRECALL_PORT`):

   ```bash
   ccmem install-daemon   # macOS — auto-start at login
   # or
   ccmem                  # foreground, any OS
   ```

If the daemon is not running, hooks log a warning to stderr and exit cleanly — they never block Claude Code.

## Available Hooks

| Script | Claude Code Event | Action |
|--------|------------------|--------|
| `session-start.mjs` | `SessionStart` | GET `/memory/startup` with the project name (4-tier: cross-project + cold + recent-confidence + FTS fallback), write matching memories to stdout (Claude prepends them to context) |
| `session-end.mjs` | `SessionEnd` | In Orca chat, start background Sonnet extraction unless `CCRECALL_HOOK_EXTRACT=off`. Then POST `/session/end` to mark the session ended and request reindexing if needed, even when extraction is disabled. |
| `user-prompt-submit.mjs` | `UserPromptSubmit` | GET `/memory/prompt` with the prompt's topics, write related memories to stdout. Runs on **every** prompt — see the restraint notes below |

Orca workers and terminal sessions skip hook extraction. The terminal wrapper
handles its own extraction. Orca chat uses your Claude plan or API key and
skips new runs once recorded hook costs reach `CCRECALL_HOOK_DAILY_CAP_USD`
(default $2 per local day). Runs already in progress can take the total over
that limit. If you resume a session after it was extracted, the next SessionEnd
extracts only what was added since, and skips the run (`no-new-content`) when
you said nothing new. A run that was cut short is extracted again in full. If
the extraction log cannot be written, or the saved memories cannot be read,
nothing is extracted. See `~/.ccrecall/hook-extract.log` for diagnostics and
`~/.ccrecall/extract.log.jsonl` for costs and skip reasons.

## Finding the Hook Scripts

When installed from npm, the hook files live under your global `node_modules`. Look up the absolute path once — you'll paste it into `settings.json` in the next step.

```bash
# npm
HOOKS_DIR="$(npm root -g)/@tznthou/ccrecall/hooks"

# pnpm
HOOKS_DIR="$(pnpm root -g)/@tznthou/ccrecall/hooks"

# yarn v1
HOOKS_DIR="$(yarn global dir)/node_modules/@tznthou/ccrecall/hooks"

echo "$HOOKS_DIR"
# Example: /usr/local/lib/node_modules/@tznthou/ccrecall/hooks
```

> Developing from a cloned repo? Skip the lookup and point directly at `<repo>/hooks/`.

## Installation

Add to `~/.claude/settings.json` (or a project-scoped `.claude/settings.json`). Replace `{HOOKS_DIR}` with the path you printed above:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node {HOOKS_DIR}/session-start.mjs"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node {HOOKS_DIR}/session-end.mjs"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node {HOOKS_DIR}/user-prompt-submit.mjs"
          }
        ]
      }
    ]
  }
}
```

Omit the `UserPromptSubmit` block if you only want memories at session start —
it is the one hook that runs on every prompt.

Restart any running Claude Code sessions — settings changes don't hot-reload.

## Environment Variables

- `CCRECALL_PORT` — override the HTTP port (default `7749`)

## Verifying the Hook

Manually trigger `session-end.mjs` from your terminal:

```bash
echo '{"session_id":"test-session","hook_event_name":"SessionEnd","reason":"other"}' \
  | node "$HOOKS_DIR/session-end.mjs"
```

With the daemon running, this POSTs to `/session/end`. The hook prints diagnostics to stderr.

Live-tail the daemon log to watch real hook invocations land:

```bash
tail -f ~/Library/Logs/ccrecall/ccrecall.out.log   # macOS LaunchAgent
# or watch the terminal running `ccmem` in foreground
```

## Troubleshooting

**Q: Hooks seem to never trigger.**

1. Validate `settings.json` — `jq . ~/.claude/settings.json` (any parse error silently disables hooks).
2. Start a fresh Claude Code session — hook config doesn't apply to running sessions.
3. Confirm the daemon is up — `curl http://127.0.0.1:7749/health`.
4. Run the "Verifying" command above — this isolates whether the issue is the hook script, the daemon, or Claude Code's hook wiring.

**Q: `npm root -g` points somewhere unexpected.**

`nvm` / `fnm` / `volta` use per-version prefixes. After switching Node versions, `npm root -g` moves — the `$HOOKS_DIR` in `settings.json` needs to be re-computed and updated.

**Q: Hook logs an error but settings look right.**

Check the daemon side: `~/Library/Logs/ccrecall/ccrecall.err.log` (macOS) or the foreground terminal. Common culprits: port conflict (see `docs/launchd.md`), DB permission, or a corrupted `~/.ccrecall/ccrecall.db`.

## Design Notes

- **Non-blocking**: hooks exit quickly; errors go to stderr and the script exits 0 — never blocks Claude Code
- **Skip on `resume`**:
  - SessionEnd: `reason === 'resume'` means the session continues
  - SessionStart: `source === 'resume'` means the context is already loaded
- **SessionStart query strategy**: uses the last path segment of `cwd` as a keyword. Default strategy `startup-v1` calls `/memory/startup` (4-tier: cross-project + cold + recent-confidence + FTS fallback); legacy strategy calls `/memory/query` (project-name FTS only). Controlled by `CCRECALL_SESSION_START_STRATEGY` env var
- **SessionStart stdout = context injection**: only memories are written to stdout; all errors and diagnostics go to stderr to avoid polluting Claude's context
- **Timeouts**: SessionEnd 5s, SessionStart 2s (tighter because it sits on the pre-prompt critical path), UserPromptSubmit 300ms (tightest — it blocks every prompt)
- **UserPromptSubmit restraint**: this hook fires on every prompt, and injected context accumulates in the conversation rather than being replaced ([claude-code#40216](https://github.com/anthropics/claude-code/issues/40216)), so each injection is permanent weight. It therefore skips short prompts and slash commands without any network call, suppresses memories already surfaced in the session, and stops entirely after 8 memories per session. Set `CCRECALL_PROMPT_RECALL=off` to disable it without editing `settings.json`
- **Extraction runs with both memory hooks off**: post-session extraction is itself a headless `claude -p` session, and Claude Code fires these hooks for it too. `scripts/post-session-extract.sh` and `scripts/backfill-extract.sh` therefore start it with `CCRECALL_SESSION_START_STRATEGY=off` and `CCRECALL_PROMPT_RECALL=off`; otherwise memories would be injected into the extraction model and counted as surfaced although no one read them
