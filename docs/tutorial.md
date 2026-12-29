# Using ccRecall — From Zero to Cross-Session Memory

> [中文](tutorial_zh.md)

## What Is This

You have a genius friend named Claude who codes, debugs, and refactors better than most humans — but he has goldfish memory. Every time you close the session, everything resets. The bug you solved together yesterday? Strangers again tomorrow. The architecture you spent 20 minutes explaining? You'll explain it again next week.

ccRecall is Claude's memory implant. It reads the JSONL conversation logs Claude Code writes to `~/.claude/projects/`, quietly extracts the key moments into SQLite, and slips a note to Claude on the next session: "Last time you decided on approach A and fixed bug B." The service itself runs locally at zero API cost; the optional memory extraction uses Claude.

If you want the deep mechanics, jump to "Going Deeper" at the end.

---

## Before You Start

This tutorial assumes you have:

- **Claude Code CLI** installed ([official guide](https://docs.anthropic.com/claude-code) if not)
- **macOS** for auto-start (Linux / Windows for the daemon itself is cross-platform; auto-start is planned for a future release)
- **Node.js 22, or 24.22 or later** (`node --version` to check)
  - ccRecall's database module, better-sqlite3 11.10.0, comes precompiled for Node.js 22 but not for 24, so on Node.js 24 `npm install -g @tznthou/ccrecall` compiles it from source on your machine. Install the build tools first — on **macOS**, the Xcode Command Line Tools (`xcode-select --install`); on **Linux**, `python3`, `make`, and a C++ compiler such as `g++`. Without them the install fails, and so does `npm rebuild -g`, which you need to run whenever you switch to a new Node.js major version.
- Basic terminal comfort

You don't need to know SQLite, FTS5, or MCP internals — they'll come up as needed.

---

## Three Steps to Get Running

### Step 1: Install

```bash
npm install -g @tznthou/ccrecall
```

You'll get three CLI commands:

- `ccmem` — runs the daemon (the core service)
- `ccmem-mcp` — the MCP server Claude Code calls
- `ccmem-backfill` — runs memory extraction for past sessions that were missed

> Why is the CLI named `ccmem`? Because `ccrecall` on npm is already taken by [spences10/ccrecall](https://github.com/spences10/ccrecall), an unrelated analytics-focused tool. The project is still called ccRecall; only the binary name sidesteps the conflict.

### Step 2: Run the Daemon at Login (macOS)

```bash
ccmem install-daemon
```

This:
1. Writes a LaunchAgent plist to `~/Library/LaunchAgents/com.tznthou.ccrecall.plist`
2. Creates the log directory `~/Library/Logs/ccrecall/`
3. Starts the daemon immediately and at every login

**Linux / Windows / just-trying-it-out** folks can run it in the foreground instead:

```bash
ccmem    # stays in foreground; Ctrl+C to quit
```

### Step 3: Wire It to Claude Code (MCP)

```bash
claude mcp add ccrecall --scope user -- ccmem-mcp
```

This registers ccRecall's MCP server (`ccmem-mcp`) with Claude Code. `--scope user` means it's available in every project.

---

## How It Runs in the Background

After the three setup steps you might reasonably wonder: does it just keep running on its own, or do I have to babysit something? The short answer is **you don't** — four moving parts handle the work:

1. **The daemon**
   `ccmem install-daemon` wires ccRecall into macOS LaunchAgent, so it comes up at login and sits idle on `127.0.0.1:7749` waiting for HTTP requests. If the Mac is awake, the daemon is alive.

2. **The watcher**
   The daemon points chokidar at `~/.claude/projects/`. Whenever Claude Code writes a new session JSONL, the watcher notices within seconds, indexes it, and updates SQLite. No manual rescans, no cron jobs.

3. **A 10-minute backstop**
   Filesystem events occasionally drop — sleep/wake, external disks, edge cases — so every ten minutes the daemon does a full rescan as a safety net. Anything the watcher missed lands here.

4. **Hooks**
   The next section walks you through wiring these up. Once configured, Claude Code calls ccRecall at three moments automatically:
   - **SessionStart**: relevant memories are injected into Claude's context *before* your first prompt — you never have to ask it to "look something up"
   - **UserPromptSubmit**: memories related to the prompt you just sent are injected, at most 8 per session
   - **SessionEnd**: the hook confirms the just-finished session is indexed (triggering a rescue reindex if the daemon hasn't seen the JSONL yet). Memory *writing* happens separately: the optional post-session extraction wrapper distills the session via Sonnet into keyed memories (in Orca chat, this hook starts that extraction itself, on by default), and manual `recall_save` works any time.

The takeaway: **install + hooks = set and forget**. ccRecall accumulates on its own.

---

## Wiring Hooks (One Line)

Step 3 covered MCP — that's Claude pulling memories on demand. Hooks are the other half: they fire automatically when a session starts, on every prompt, and when it ends, and they're what makes the memory layer accumulate without you thinking about it.

```bash
ccmem install-hooks
```

This command:
1. Locates `~/.claude/settings.json` (creates an empty `{}` if missing)
2. Backs up the original to `settings.json.bak-<timestamp>`
3. Merges (not overwrites) SessionStart, SessionEnd and UserPromptSubmit registrations into the `hooks` object
4. Leaves any other hooks you already configured completely alone

**Restart any running Claude Code sessions** after install — hook config doesn't hot-reload.

Preview without writing: `ccmem install-hooks --dry-run`.
Remove later: `ccmem uninstall-hooks` (only deletes ccRecall's own entries; your other hooks stay).

### Verifying the hook fires

The SessionEnd hook's job is index confirmation, so watch the daemon log for
`/session/end` landing:

```bash
# Tail the daemon log, then open a fresh Claude Code session, chat briefly, close it
tail -f ~/Library/Logs/ccrecall/ccrecall.out.log

# The session should be indexed within seconds
curl "http://127.0.0.1:7749/session/last?cwd=$PWD" | jq
```

Outside Orca chat, the `memories` table count won't move from a hook fire alone —
memories are written by the post-session extraction wrapper or a manual
`recall_save`.

---

## Enabling Automatic Memory Extraction (Optional)

Steps 1–3 plus hooks give you memory **injection** and manual `recall_save`. To also get **automatic** memory extraction — where Sonnet distills each session into keyed memories after it ends — source the extraction wrapper in your shell. (Orca chat doesn't need this: once the hooks are installed, extraction runs when a chat ends. Set `CCRECALL_HOOK_EXTRACT=off` to turn it off.)

```bash
# Add to ~/.zshrc or ~/.bashrc (adjust if you used pnpm/yarn)
source "$(npm root -g)/@tznthou/ccrecall/scripts/post-session-extract.sh"
```

Then use `ccrecall-extract` instead of `claude`:

```bash
ccrecall-extract            # instead of: claude
ccrecall-extract --resume   # all claude flags work
```

After each session ends, the wrapper automatically:
1. Queries the daemon for the just-ended session's metadata
2. Builds a text-only transcript from the JSONL (~50x smaller than the raw file)
3. Sends it to Sonnet to extract 0–5 lasting memories via `recall_save`

Most users alias it:

```bash
# Add to ~/.zshrc or ~/.bashrc
alias ccdm='ccrecall-extract'
```

**Requirements:** `jq` and `curl` must be on PATH (both come pre-installed on macOS).

**Skip extraction for a single session:** `CCRECALL_SKIP_EXTRACT=1 ccrecall-extract`

**Choose the extraction's effort:** add `export CCRECALL_EXTRACT_EFFORT=medium` to your shell profile (`low`, `medium`, `high`, `xhigh` or `max`; the default is `high`). Lower levels run faster and saved fewer memories when we measured them.

**Choose the session's permission mode:** the wrapper starts your interactive session with `--dangerously-skip-permissions` unless you add `export CCRECALL_PERMISSION_MODE=auto` (or `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions`) to your shell profile; it then starts with `--permission-mode` set to that mode. A value that is not a mode falls back to `--dangerously-skip-permissions` with a warning. The extraction run keeps its own restricted permissions either way.

**What extraction costs:** each extraction is a short Sonnet session. On a Claude subscription it counts against your plan's usage like any other session. With an `ANTHROPIC_API_KEY` it is billed, and each run is capped at `CCRECALL_EXTRACT_MAX_BUDGET_USD` (default `0.50`). The runs we measured cost $0.21–0.39 at `high` and $0.64–0.97 at `max`, so raise the cap before choosing `max`. Orca chats are sent whole, up to 600,000 bytes, so a long one costs more: one of 457 KB cost $1.07 at `high`. When more than 200,000 bytes are sent, the default cap for that run is `2.00`.

**What gets sent:** the conversation text goes to Claude through Claude Code, without redaction. Tool calls, tool results and thinking are left out. [SECURITY.md](../SECURITY.md#threat-model) has the full list.

**Without this step**, terminal sessions only add memories when you explicitly call `recall_save` during a session. In a terminal, the extraction wrapper is what makes the memory layer grow automatically.

---

## Verify It's Working

### Is the daemon alive?

```bash
curl http://127.0.0.1:7749/health
```

`{"status":"ok"}` means yes. `7749` is the default port; override with `CCRECALL_PORT` in the plist if you need to.

### Is MCP connected?

Start a fresh Claude Code session and ask something like:

> "Have we talked about xxx before?"

Claude should proactively invoke `mcp__ccrecall__recall_query` to search your past conversations. Seeing "looking up memories" in the tool calls means the connection is live.

### Why your first query might come up empty

On first boot, the daemon kicks off `runIndexer` to walk every historical JSONL under `~/.claude/projects/` and build the index. The file watcher only arms itself after that pass completes. Empty results during this window aren't a bug — they're the index still warming up. A dozen sessions take a few seconds; hundreds can take a minute or two.

Tail the log if you want to watch the progress:

```bash
tail -f ~/Library/Logs/ccrecall/ccrecall.out.log
# "Indexer complete." means you're good to go
```

---

## Five Everyday Scenarios

### Scenario 1: Recalling "That Bug We Fixed"

Last week you debugged a nasty race condition with Claude. You don't remember the details. New session:

```
You: Didn't we fix a race condition in the watcher? Can't remember how — look it up.
Claude: (invokes recall_query('race condition watcher'))
Claude: Found it — you used async/await to force scanProjects to complete
        before watcher.start(), sidestepping chokidar's ignoreInitial=true
        race. Commit ee64c6b.
```

ccRecall silently injected that memory into Claude's context as a ~400-token note (the default budget; callers can raise it via `maxTokens` up to 2000), and he picked up where you left off.

### Scenario 2: Actively Saving "This Is Important"

Not every decision gets saved automatically. When you hit a key trade-off you want Claude to remember next time:

```
You: Remember we chose Trusted Publishing over NPM_TOKEN — zero token
     maintenance via OIDC.
Claude: (invokes recall_save with type=decision)
Claude: Saved. I'll recall this next time npm publishing comes up.
```

### Scenario 3: Metacognition — "What Have We Been Working On?"

Some days you want to know what this project's conversations have actually been about lately:

```
You: What topics have we been discussing most on ccRecall this month?
Claude: (invokes recall_context('ccRecall') with knowledge_map)
Claude: Three main clusters:
         1. npm publishing + Trusted Publishing (last 2 weeks)
         2. pnpm packaging + CI workflow (3 weeks ago)
         3. Phase 4 forgetting curve (a month ago)
```

That's ccRecall's metacognition layer — not just individual memories, but topic clusters showing what you and the AI have actually been exploring together.

### Scenario 4: Cross-Project Knowledge Transfer (since v0.4.1)

You learned something about SQLite WAL mode while working on Project A. Now you open a new session in Project B, which also uses SQLite:

```
# In Project B's session — you never taught it about WAL here
Claude: (SessionStart hook fires, getStartupMemories runs)
        → Tier 0 finds a high-confidence memory from Project A
          about SQLite WAL via topic intersection
Claude: By the way, in a previous project we found that SQLite
        WAL checkpoint should use TRUNCATE mode for ccRecall's
        write pattern. That applies here too.
```

How it works: ccRecall's `knowledge_map` tracks which topics each project touches. When Project B has `sqlite` in its topic map (from its own sessions), Tier 0 scans memories from all other projects that also have `sqlite` topics. Memories must have confidence ≥ 0.8, and at most 3 cross-project memories surface per startup. Project-specific details (file paths, configs) stay in their origin project — only knowledge with shared topic relevance crosses the boundary.

To make a memory globally visible, omit `projectId` when saving:

```
You: Save this as a global preference — applies everywhere, not just this project.
Claude: (invokes recall_save without projectId, key='sqlite-wal-truncate')
```

---

## Going Further

### Hook internals / manual setup

The `ccmem install-hooks` step above covers most situations. If you want to edit `~/.claude/settings.json` by hand, understand the hook script internals, or troubleshoot something unexpected, see [`hooks/README.md`](../hooks/README.md) — script design notes, a manual JSON template, and the nvm/fnm "HOOKS_DIR moves after Node version switch" caveat all live there.

### macOS auto-start (daemon itself)

Step 2 covered the basic flow. For manual plist authoring, uninstall, or port-conflict workarounds, see [`docs/launchd.md`](./launchd.md).

---

## Troubleshooting

**Q: After install, `ccmem --help` says command not found.**
A: Your npm global bin isn't on PATH. Run `npm config get prefix` to see where it lives, then add `<prefix>/bin` to PATH.

**Q: Daemon won't start, log shows EADDRINUSE.**
A: Port 7749 is taken by something else. Override it:
```bash
export CCRECALL_PORT=17749
ccmem install-daemon    # reinstall plist with the new port
```

**Q: Claude never calls recall_query.**
A: Check `claude mcp list` shows `ccrecall`. If not, re-run `claude mcp add`. Claude doesn't always decide to call it on its own — name the tool explicitly and it will:
- To look up: "use recall_query to search for xxx"
- To save: "use recall_save to remember xxx"

**Q: Are my conversations uploaded anywhere?**
A: Not to any server of ours: the SQLite DB stays in `~/.ccrecall/`, and the daemon, the hooks and the MCP server make no outbound connection. But some of it does go to Claude, through Claude Code. Memories used in a session become part of that conversation. Memory extraction runs `claude -p` and sends the conversation text of a finished session; it is on by default for Orca chat once the hooks are installed (`CCRECALL_HOOK_EXTRACT=off` turns it off), and in a terminal it runs only if you use `ccrecall-extract` or `ccmem-backfill`. See [SECURITY.md](../SECURITY.md#threat-model) for exactly what is sent.

**Q: Does it modify `~/.claude/`?**
A: Only when you run `ccmem install-hooks` or `ccmem uninstall-hooks`. Those edit the hook entries in `~/.claude/settings.json` and back up the existing file next to it first. Everything else is read-only against `~/.claude/`: ccRecall keeps its data in `~/.ccrecall/` and its logs in `~/Library/Logs/ccrecall/`.

---

## Uninstalling

```bash
# 1. Stop and unregister the LaunchAgent
ccmem uninstall-daemon

# 2. Unregister the MCP server from Claude Code
claude mcp remove ccrecall -s user

# 3. Remove the npm package
npm uninstall -g @tznthou/ccrecall

# 4. (Optional) Wipe the data and logs
rm -rf ~/.ccrecall ~/Library/Logs/ccrecall

# 5. (Optional) Clean up hook entries
ccmem uninstall-hooks
```

The first three steps take ccRecall fully offline. Skip steps 4–5 if you want to keep the memory DB around in case you reinstall later.

---

## Going Deeper

- **How it works (10-year-old version)**: [`docs/research/ccrecall-for-kids.md`](./research/ccrecall-for-kids.md) — the five-step pipeline explained via a goldfish-friend metaphor
- **Architecture rationale**: [`docs/architecture.md`](./architecture.md) — why the daemon runs three engines, why `awaitWriteFinish` is 500ms, why `rescueReindex` bypasses the watcher
- **AI long-term memory design**: [`docs/research/ai-long-term-memory-design.md`](./research/ai-long-term-memory-design.md) — forgetting curve, compression pipeline
- **Architectural lineage**: [`docs/research/ccrewind-memory-service-architecture.md`](./research/ccrewind-memory-service-architecture.md) — modules extracted from ccRewind

Found a bug or have a question? Open a [GitHub Issue](https://github.com/tznthou/ccRecall/issues).
