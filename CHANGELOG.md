# Changelog

All notable changes to ccRecall are recorded here.

Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/) (anything under `1.0`
is pre-stable — breaking changes are documented but the minor number is used
more like an iteration counter than a strict SemVer major).

[中文版](CHANGELOG_ZH.md)

---

## [Unreleased]

### Added

- **Background extraction for Orca chat** — SessionEnd starts a Sonnet run
  before notifying the daemon. Set `CCRECALL_HOOK_EXTRACT=off` to disable it.
  Workers and terminal sessions skip this step. Hook and backfill runs record
  costs in `extract.log.jsonl`. New hook runs stop when recorded hook costs
  reach `CCRECALL_HOOK_DAILY_CAP_USD` (default $2 per local day).

  If you resume a chat after it was extracted, only what you added since is
  extracted the next time it ends. A chat of up to 600,000 bytes is sent whole;
  a longer one loses its beginning, not its end. A run saves up to 5 memories,
  or 10 when it sends more than 100,000 bytes. Long chats cost more: one of
  457 KB cost $1.07. If the log cannot be written, nothing is extracted, because
  the next run would not know where to start.
- **Compression now keeps the original text.** Compressing an old memory used to
  overwrite it with a short summary. The full text is now stored next to the
  summary, and opening the memory by its key in `recall_query` returns it. Search
  and injected context still use the summary, and old memories are still deleted
  on the same schedule. Memories compressed before this version cannot get their
  text back this way: it was already overwritten. (#85)

  Restart the daemon first, as soon as the upgrade finishes: `ccmem
  install-daemon` on macOS; elsewhere, restart it the way you started it.
  `install-daemon` takes `CCRECALL_DB_PATH` and `CCRECALL_PORT` from the current
  shell and falls back to the defaults, so set any custom value first. The first
  process to open the database on the new version updates it, and until that
  happens an old daemon still discards the text it compresses. From then on the
  database itself keeps the text, even when a process still running the old
  version does the compressing. Then restart your Claude Code sessions: one that
  was open before the upgrade keeps its old MCP server, which cannot open a
  memory by its key.

### Removed

- **Unused exports in `dist/core`.** Nothing in ccRecall called them. The
  commands, hooks, HTTP API and MCP tools work as before, and the database is
  unchanged. This matters only if your own code imports files from the installed
  package, which was never a documented use:
  - `dist/core/index.js` is gone. Import from the module itself, such as
    `dist/core/database.js`.
  - `Database` no longer has `getSubagentSessions`, `deleteSubagentSessions`,
    `getMemoriesBySessionId`, `getOrphanMemoryIds`, `getStaleMemoryIds` or
    `getSessionTopicKeys`.
  - `buildHookEntry` and the types `SubagentSession` and `MemoryQueryResult` are
    gone. `MessageInput` keeps only the three fields that indexing reads: `uuid`,
    `inputTokens` and `outputTokens`. The indexer's progress type no longer lists
    `'parsing'`, a phase it never reported.
- **Two scripts that never ran from the npm package.**
  `scripts/backfill-memory-topics.ts` and `scripts/recall-hit-rate-report.ts`
  need the TypeScript source and `tsx`, and the package includes neither. They
  are still in the repository: run them in a clone, after `pnpm install`.

### Fixed

- **Compression no longer overwrites a memory saved at the same moment.** If a
  save replaced a memory just after the daemon had picked it for compression, a
  summary of the old text was written over the new text. The daemon now skips a
  memory that changed after it was read, and does the same before deleting one.
  An old daemon still overwrites or deletes such a memory until you restart it.
- **Opening the database during an upgrade waits its turn.** If another process
  was writing at that moment, or was applying the same upgrade, the open failed
  at once with "database is locked" or a constraint error. It now waits up to 5
  seconds before failing.
- **`recall_query` can now open a memory by its key.** Injected excerpts end
  with "recall_query a [key] for the full text", but keys were never searchable,
  so following that found nothing, and any result was clipped to 150 characters
  anyway. Passing a key as the whole query now returns everything stored for that
  memory, including one that belongs to another project. Memories that an earlier
  version already compressed are marked as compressed: their original text is no
  longer stored. Keyword search is unchanged. Restart Claude Code sessions
  after upgrading so they load the new MCP server.
- **Prompts sent by tools no longer pull in memories.** Background-task
  notifications, Orca worker dispatches and messages relayed between agents
  reach the prompt hook like anything you type, and the paths and boilerplate in
  them matched unrelated memories. A prompt that opens with one of these markers
  now gets no memory. Mentioning a marker later in a prompt of your own changes
  nothing. Restart the daemon after upgrading to pick this up.
- **Compressing a memory no longer replaces it with a summary of its session.**
  When a memory was the only one saved from its session, compression swapped its
  text for the session's automatic summary, such as a list of tools used, or for
  the prompt that opened the session. What the memory said was gone from search
  and from injected context. Compression now keeps the start of the memory's own
  text: the first 150 characters, then the first 80. Text that already fits is
  left as it is. Memories that were already replaced are not repaired. Restart
  the daemon after upgrading to pick this up.
- **Pasted images no longer count as the topic "image".** The `[Image #1]`
  placeholder that stands for an image in a prompt matched every memory filed
  under `image`. It is now ignored, both when matching a prompt and when saving a
  memory. The word "image" in ordinary text still counts. Memories already filed
  under `image` stay there. Restart the daemon and your Claude Code sessions
  after upgrading to pick this up.
- **`recall_save` now stores a memory's text and topics together.** Topics
  decide which memories get injected, and they were stored in a separate step.
  Replacing a memory with text that has no topics left the old ones in place.
  Two saves to the same key at the same moment could leave one's text with the
  other's topics. When automatic extraction tried to replace a memory you wrote,
  the text was kept but its topics were swapped. If only the topics can't be
  written, the new text is still saved and any old topics stay with it. If the
  whole save fails, as it can on a full disk, you get an error and the existing
  memory is left as it was. This update does not change topics that are already
  wrong. Restart your Claude Code sessions after upgrading to pick this up.
- **`install-hooks` and `uninstall-hooks` no longer drop `matcher` from your
  hooks.** Both commands rewrote the hook blocks in `~/.claude/settings.json`
  with only the list of commands, so a hook limited to `startup`, for example,
  began to run every time. Every other field on a block, and fields such as
  `timeout` on an outdated ccRecall entry, were lost the same way. They are now
  kept. A `matcher` that is already gone does not come back by itself: each run
  that changed the file saved the previous version next to it as
  `settings.json.bak-<time>`, so you can copy it from there.
- **`install-hooks` no longer replaces your own scripts or what you add to a
  ccRecall hook.** Any command that ran a file named `session-start.mjs`,
  `session-end.mjs` or `user-prompt-submit.mjs` was taken for an old ccRecall
  hook and overwritten. Now the script also has to belong to ccRecall. When an
  old ccRecall hook is updated, a plain environment variable before it or a
  command chained after it stays. If a command is too complex to update safely,
  for example because it uses quotes, it is left alone, no second hook is added,
  and a notice tells you which entry to check.
- **`uninstall-hooks` now also removes ccRecall hooks left by an older install**,
  such as one under a previous Node version. A ccRecall hook you added something
  to is left in place, with a notice.
- **`install-hooks` keeps a `settings.json` symlink whose target does not exist
  yet.** The link was replaced by a regular file. The settings are now written
  to the file it points to. If that file can't be created, for example because
  its folder is missing, you get an error and nothing is changed.
- **Two maintenance scripts now follow `CCRECALL_DB_PATH`.**
  `scripts/backfill-memory-topics.ts` and `scripts/recall-hit-rate-report.ts`
  always opened `~/.ccrecall/ccrecall.db` unless you passed `--db`. If you had
  moved your database, the first updated the wrong one and the second reported on
  it. `--db` still wins, and nothing changes if the variable is not set.
- **Automatic extraction can no longer overwrite a memory you saved yourself.**
  Sonnet was asked to mark what it saves as extracted, and that mark is what
  protects your own memories. When it left the mark out, the save counted as
  yours and could replace a memory of yours with the same key. The MCP server
  that extraction starts now adds the mark to every save itself. Memories that
  were already saved without it stay as they are.
- **Automatic extraction no longer changes anything on a memory you saved
  yourself.** Its text was already kept when extraction tried to replace it, but
  the memory was still linked to the chat being extracted. That gave it the wrong
  source and made it eligible for automatic deletion, and a memory you had saved
  for every project could stop turning up in searches from any of them. A refused
  save now leaves the memory exactly as it was. Links that were already added
  stay. If you replace an extracted memory with your own, its old link is removed
  unless your save names a session. A memory you saved with a session id can still
  be deleted automatically. Restart your Claude Code sessions after upgrading to
  pick this up.
- **Replacing a memory no longer mixes the sources of two chats.** When two chats
  saved the same key, the memory could end up with one chat's session and the
  other's message. The two are now replaced together. A memory already mixed up
  this way loses the wrong message the next time extraction updates it.
- **Sessions no longer start without memories because the daemon was busy.**
  Each time a transcript changed, the daemon rebuilt the topic index of every
  project and answered nothing until it was done. With several hundred projects
  that took over 2 seconds, longer than the hooks wait. It now rebuilds only the
  projects that changed. The full rebuild still runs at startup and every 10
  minutes, and lets waiting requests through. Restart the daemon after upgrading
  to pick this up.

## [0.12.0] — 2026-12-13

### Added

- **`CCRECALL_PERMISSION_MODE` picks the permission mode your session starts
  in.** `ccrecall-extract` always started the interactive session with
  `--dangerously-skip-permissions`, so auto mode, or any other mode, was out of
  reach through it. Export the variable from your shell profile as `default`,
  `acceptEdits`, `plan`, `auto`, `dontAsk` or `bypassPermissions`, and the
  session starts with `--permission-mode` set to that mode. Leave it unset and
  nothing changes. A value that is not a mode is never passed on: the session
  starts with `--dangerously-skip-permissions` as before, with a warning that
  leaves the value out, so a typo changes nothing rather than flooding the
  session with permission prompts. The extraction run keeps its own restricted
  permissions whatever you pick. Open a new terminal to pick this up: your
  shell loads the wrapper when it starts. (#156)

### Fixed

- **The "workspace is not trusted" warning no longer fires in a trusted
  workspace.** The check looked up only the current directory in
  `~/.claude.json`. Claude Code's trust covers subdirectories, so a project
  inside a trusted folder never gets a trust prompt of its own and its own
  entry stays `false`. There the warning showed on every run and asked you to
  accept a prompt that never appears. A trusted parent at any level now
  counts, and a directory with no `.claude/settings.json` gets no warning,
  since an untrusted workspace there has nothing to lose. If `~/.claude.json`
  can't be read, nothing is printed. Open a new terminal to pick this up.
  (#155)
- **The daemon no longer stalls for seconds while your sessions are
  active.** After any transcript changes, the indexer rebuilds every
  project's topic map, and one query in that rebuild read the whole
  memory-topic table once for each project. While a session was writing, the
  daemon sat near full CPU, and requests waited for each pass to finish. The
  prompt hook gives up after 300 ms, so a prompt that arrived during a pass
  got no memory, with nothing to say why. The query now reads only the
  memories it needs. The topic map comes out exactly the same: on the
  maintainer's database (177k topic rows, 115 projects), rebuilding with the
  old and new query gave byte-identical results, and one indexer pass went
  from about 3.9 s to about 1.1 s. Most of the second that remains is
  rebuilding projects that didn't change (#159). (#158)

### Upgrade checklist

- Update: `npm install -g @tznthou/ccrecall`.
- **Restart the daemon** to get the indexer fix: `ccmem install-daemon` on
  macOS; elsewhere, restart it the way you started it. Until it restarts, it
  keeps running the old query. (#158)
- **Reopen your Claude Code sessions** when it suits you. `recall_save`
  rebuilds the same topic map inside the MCP server, which each session starts
  for itself, so a session that was open before the upgrade keeps the old
  query. The map it writes is the same, only slower to build. (#158)
- **Open a new terminal** for the wrapper changes: your shell loads the
  wrapper when it starts. (#155, #156)
- `CCRECALL_PERMISSION_MODE` does nothing until you set it; leave it unset and
  sessions start as before. (#156)
- There is no migration and nothing to run once.
- **Coming from 0.10.x or earlier?** Follow the 0.11.0 entry below first: move
  off Node.js 20, and on Node.js 24 install the build tools before upgrading,
  because installing there compiles the database module.

## [0.11.0] — 2026-10-26

### Security

- **Node.js 24 is supported, and the end-of-life Node.js 20 is dropped.** The
  declared range was `>=20.0.0 <23.0.0`, which meant 20 and 22. Node.js 20
  reached end-of-life on 2026-04-30 and no longer gets security fixes, yet it
  was still in that range and in CI. Node.js 24 gets security fixes until
  April 2028 but sat outside the range, so upgrading for those fixes left you
  on a version ccRecall did not declare. The range is now
  `^22.0.0 || ^24.22.0`: two LTS lines that still get security fixes, and the
  two that CI tests, each on its newest patch. The 24 line starts at 24.22.0
  because 24.19.0 through 24.21.x carry a Node.js regression that aborts
  better-sqlite3 when a statement is garbage-collected
  ([nodejs/node#65446](https://github.com/nodejs/node/issues/65446)); 24.22.0
  fixed it. If you are on one of those releases, update to the latest 24.x.
  Node.js 26 becomes LTS on 2026-10-28 and will be added once CI runs on it.

  After moving to a new major version of Node.js, run `npm rebuild -g`, then
  `ccmem install-daemon` (macOS; elsewhere, restart the daemon the way you
  started it). The rebuild recompiles ccRecall's native database module for
  the new Node, and `install-daemon` restarts the daemon on it. Skip the
  rebuild and both the daemon and the MCP server fail to load that module and
  stop quietly: memories are no longer injected, and extraction is skipped at
  the end of every session. That is how the maintainer's own daemon stayed
  down for two days after a security upgrade to Node.js 24.

  There is no migration, and nothing in the daemon, the MCP server, the hooks
  or the wrapper changed, so none of them needs a restart; the daemon reports
  the version it started with until it next restarts.

## [0.10.1] — 2026-10-19

### Fixed

- **Skill files no longer crowd your conversation out of extraction.** When a
  skill loads, by slash command or by Claude's own Skill tool call, Claude Code
  writes the whole skill file into the transcript as a message flagged
  `isMeta`, and extraction read it as you speaking. How much of the transcript
  that takes depends on how many skills a session loads. In the maintainer's 29
  extractions from October 14 to 19, skill bodies were 20–86% of it, 48% at the
  median; in one of the maintainer's four-hour sessions a single 290 KB skill
  body filled 96% of the 200 KB that extraction reads, so the model saw the
  first 4% of the conversation and saved a setting that had been tried and
  withdrawn later that day. Flagged records now stay out, and so do Claude
  Code's other flagged notices: local-command caveats, image sizes, classifier
  and usage-limit notices. What you type after a slash command is recorded on
  its own and is still read, as are messages from another Claude session, which
  Claude Code flags the same way. `ccmem-backfill` uses the same filter.

  The wrapper is sourced when a shell starts, so the change reaches a terminal
  only once it is reopened or the wrapper is sourced again. Nothing in the
  daemon or the MCP server changed, so neither needs a restart; the daemon
  reports the version it started with until it next restarts.

  If your sessions load skills, each extraction now sends less text, so a run
  costs less with an `ANTHROPIC_API_KEY` and uses less of a subscription's
  quota. We have not measured by how much.

  Sessions extracted before you upgrade keep the memories they got. To read one
  again with the new filter, run `ccmem-backfill --force <session-id>` while its
  transcript still exists (Claude Code deletes transcripts after 30 days by
  default); some of the memories it saves may repeat ones the session already
  has. In the maintainer's transcripts from the last 30 days, 8 of 183 sessions
  were longer than the 200 KB that extraction reads; with the new filter, none
  are.

## [0.10.0] — 2026-10-16

### Added

- **`CCRECALL_EXTRACT_EFFORT` sets the effort extraction runs at, and the start
  message names it.** The levels are `low`, `medium`, `high`, `xhigh` and
  `max`; the default is `high`. Export it from your shell profile, which also
  reaches `ccmem-backfill`, a separate process that reads the same variable.
  Extraction now opens with `🧠 ccRecall: extracting memories from session
  (effort high)...`, and `ccmem-backfill` names the level in its header. A
  value that is not one of those levels is never passed on to Claude Code,
  which would accept it without a word: the run goes ahead at `high`, with a
  warning. That includes `auto`, which Claude Code also takes: on Claude Code
  2.1.300 it ran Sonnet 5.5 at `high` every time we tried, not at the model
  default its documentation describes. Your interactive sessions keep their
  own effort.

  If you extract with an `ANTHROPIC_API_KEY`, each run is capped at
  `CCRECALL_EXTRACT_MAX_BUDGET_USD` (default `0.50`). On the two sessions we
  measured, four runs at `max` cost $0.64–0.97 each in API terms, and the two
  at `high` with the shipped settings $0.21 and $0.39, so raise the cap along
  with the effort before choosing `max`. `xhigh` was not measured.

### Fixed

- **Extraction takes seconds, not minutes, when your shell exports a high
  effort.** `CLAUDE_CODE_EFFORT_LEVEL` outranks `--effort` and every
  `effortLevel` setting, and the extraction run inherits your shell's
  environment, so anyone who exports `max` for their interactive sessions ran
  every extraction at max as well. Measured on two real sessions, 90–95% of
  each run went to thinking before the first memory was saved, for 261–355
  seconds end to end. The wrapper and `ccmem-backfill` now pin extraction to
  `high`. Over nine runs of the shipped scripts on the same two sessions,
  extraction took 25–42 seconds and saved three to five memories a run, on
  average as many as max had. Your interactive sessions keep whatever effort
  you gave them.

  The pin overrides whatever effort you had, exported, in your settings or
  none at all, so if you never set one, extraction now runs higher than it
  did. With nothing set, Claude Code runs Sonnet 5.5, which `--model sonnet`
  selects on the Anthropic API, at medium. On the same two sessions, one run
  each at medium took 15 and 20 seconds and saved two and four memories; at
  high, 40 and 26 seconds and five each, with 1.1 to 2.9 times the output
  tokens. To go back to medium, set `CCRECALL_EXTRACT_EFFORT=medium` (see
  Added).

  The wrapper is sourced when a shell starts, so the change reaches a terminal
  only once it is reopened or the wrapper is sourced again.

### Security

- **Extraction runs with only the tools it uses.** It reads a transcript that
  its own prompt treats as untrusted, and it used to do so under
  `--dangerously-skip-permissions` with every MCP server you had registered:
  Bash, and any Gmail, Google Drive or Calendar connector you had linked, with
  nothing asking first. It now starts ccRecall's own MCP server and no other
  (`--strict-mcp-config`), gets no built-in tools (`--tools ""`), has
  `recall_save` and `recall_query` on an allowlist, and runs under
  `--permission-mode dontAsk`, which refuses anything else instead of asking.
  Skills are switched off too. Without ToolSearch the model takes tool names
  from the prompt, and one test run that guessed the bare `recall_save` failed,
  so the prompt now spells the full name, `mcp__ccrecall__recall_save`. The
  detector for calls printed as text (#75) recognises the full name as well.

  The server it starts is the one shipped next to the wrapper
  (`dist/mcp/server.js`, in the installed package or your checkout), with the
  `ccmem-mcp` bin as the fallback, and it inherits your shell's environment. If
  you set `CCRECALL_DB_PATH` only through `claude mcp add -e`, export it in your
  shell as well; the daemon installer already reads it from there.

## [0.9.2] — 2026-10-15

### Fixed

- **Extraction no longer gets memories injected into it.** The extraction step
  is a headless `claude -p` session, and Claude Code runs the user's global
  hooks for it like any other session — so ccRecall's own SessionStart and
  UserPromptSubmit hooks injected memories into the extraction model on every
  run. Nobody read them, but each one still counted as surfaced: it bumped
  `access_count`, stamped `injection_log`, and used up the priority slot that
  startup selection gives a memory that has never been surfaced.

  In the week to 2026-10-04, extraction runs received 134 of 294 SessionStart
  injections and 50 of 204 prompt injections. Of 297 memories created
  2026-09-14..27, 38% were first surfaced in an extraction run, and only 24% of
  those reached an interactive session within a week of being written.

  The wrapper and `backfill-extract.sh` now start that run with
  `CCRECALL_SESSION_START_STRATEGY=off` and `CCRECALL_PROMPT_RECALL=off`. They
  are prefix assignments on that one command, so the shell the wrapper is
  sourced into keeps its own values, and the interactive session the wrapper
  launches is unchanged. The extraction model can still look memories up with
  `recall_query` when it chooses to.

  Two things to keep in mind when comparing telemetry across this change. The
  extraction run no longer writes a row to `startup-recall.log.jsonl`, because
  the switched-off hook returns before logging; in the week measured those rows
  were 28 of 61. And lookups the extraction model makes with `recall_query` are
  still counted as surfaced — that is an MCP tool call, not a hook.

- **`recall_save` no longer fails with "database is locked" while the daemon
  re-indexes a session.** The daemon and the MCP server write the same SQLite
  file, and the daemon holds the write lock for seconds while it re-indexes a
  large session. Saving a memory with a key runs an upsert, and it ran in a
  deferred transaction, which starts with a read. SQLite does not call the busy
  handler when a read transaction upgrades to a write, so the save failed in
  0 ms and `busy_timeout` never applied: any save that landed inside a
  re-index window failed, for a new key and an existing one alike. The upsert
  now opens with `BEGIN IMMEDIATE`, which takes the write lock before the read
  and does wait on the busy handler, so the save waits for the daemon instead.

- **Request-replay records from Claude Code 2.1.300 are no longer indexed as
  messages.** Starting with 2.1.300, Claude Code writes three new record types
  into session transcripts so that a shared transcript can reproduce each API
  request exactly: `api-request` (request parameters), `api-request-shape`
  (system prompt and tool definitions) and `api-request-blob` (a copy of a
  message as it was sent). `parseLine` turned every record it could parse into
  a message, so all three were counted. A blob also carries `role` and
  `content`, so the tool calls and text of the message it copies were counted
  a second time; and since it copies the request as sent, it brought in text
  the transcript never records as a message, such as system-role messages and
  the context Claude Code attaches to a user turn. Blobs have no `uuid`, so the
  UUID de-duplication that drops replayed entries never caught them.

  Measured on 2026-10-15 on seven 2.1.300 transcripts, parsed with and without
  the fix:

  - These records made up 16–28% of each session's message count.
  - Tool counts were inflated up to 2x (one session: `Edit` 144 instead of
    72), and with them the activity line of the session summary and the
    per-file operation counts in `session_files`.
  - Tag detection scans all message text, and the extra text tripped nearly
    every rule: two finished sessions carried 21 and 22 tags, against 15 and
    19 with these records skipped. Tags become `session_topics`, which build
    each project's `knowledge_map`, and Tier 0 startup selection ranks
    cross-project memories by the share of their topics found in that map.
    Three of the four projects already held every extra topic; the fourth
    gained three, one of them carried by 70 cross-project memories.
  - The intent line of the summary did not change in any of the seven.

  Subagent transcripts get no summary, so only their message count was wrong.

  `parseLine` now returns `null` for these three types. Migration v27 clears
  the stored mtime of every session and subagent that ended on or after
  2026-10-14, the day 2.1.300 was published, so the next index pass re-reads
  them with the fixed parser. That only works while a transcript still exists:
  Claude Code deletes transcripts after 30 days by default, and a session whose
  file is gone keeps its inflated numbers.

  The upgrade order matters. Restart the daemon as soon as the upgrade
  finishes, before any Claude Code session starts, including the extraction
  run the wrapper launches when a session ends. v27 runs in whichever ccRecall
  process is first to open the database on the new version, and a new
  session's MCP server counts. If that happens while the old daemon is still
  running, the old daemon re-reads those sessions with the old parser within
  ten minutes, and v27, already recorded as done, never runs again. To recover,
  clear the stored mtimes and restart the daemon once more:

  ```sh
  sqlite3 -cmd ".timeout 5000" ~/.ccrecall/ccrecall.db \
    "UPDATE sessions SET file_mtime = NULL WHERE ended_at >= '2026-10-14';
     UPDATE subagent_sessions SET file_mtime = NULL WHERE ended_at >= '2026-10-14';"
  ```

  `~/.ccrecall/ccrecall.db` is the default location; use your
  `CCRECALL_DB_PATH` if you set one.

- **Messages sent while Claude is working now reach extraction.** A message
  typed while Claude is busy is queued, and if the turn makes another API call
  before it ends, Claude Code folds the message into that call and records it
  only as a `queued_command` attachment, never as a user message. The
  extraction transcript read user and assistant records only, so every message
  folded in this way was invisible to it: 254 over the 198 transcripts on disk
  on 2026-10-15, 221 of them in sessions that were extracted afterwards, 143 of
  those the user's own words, for instance a correction made mid-task.

  The transcript now includes these messages under a `--- human [<uuid>] ---`
  header, at the point where they reached Claude. Task notifications, which
  Claude Code queues the same way, stay out. Two kinds of turn that are not the
  user speaking now carry their own header wherever they appear: a side-agent
  note the user forwarded (`--- side-agent note [<uuid>] ---`) and a message
  from another Claude session (`--- peer session [<uuid>] ---`). The extraction
  prompt tells the model that neither is the user's own decision.
  `backfill-extract.sh` lifts the same filter, so backfilled sessions get the
  same transcript.

  Re-running the filter over those 198 transcripts, 252 of the 254 messages now
  appear; the other two sit past the 200KB transcript cap. Outside the sessions
  that hit the cap, every segment the old filter produced is still there.

## [0.9.1] — 2026-09-22

### Fixed

- **Extraction no longer skips a session whose path case differs from the
  indexed one.** macOS filesystems are case-insensitive, so `cd ~/notes`
  succeeds against a directory really named `Notes` — and `$PWD` keeps whatever
  was typed. Claude Code names the folder under `~/.claude/projects/` from the
  real path, so the wrapper asked `/session/last` for `-Users-…-notes` while the
  indexed id was `-Users-…-Notes`. The lookup missed, and the wrapper logged
  `mode=skip reason=no-session-id`. Extraction never ran for that session.

  What kept this invisible is that a skip records `exitCode: null`, so it
  counted as a failure nowhere — not in exit-code telemetry, not in the retry
  path (which requires exit 0), and not in `backfill --from-log-all` (which
  collects non-zero exits). The skip was being logged with its `cwd` the whole
  time. Nothing read it.

  Half the classifiable occurrences were this: 7 of the 14 skips carrying a
  `cwd` (the other 56 predate that field). Four affected sessions still held
  575KB–1.7MB transcripts with zero memories extracted, and were recovered with
  `backfill-extract.sh`.

  The lookup now falls back to a case-insensitive match when the exact one
  misses. It stays a fallback: on a case-sensitive filesystem `/foo` and `/Foo`
  are genuinely different projects, so an exact hit always wins, and a spelling
  matching several projects resolves to nothing rather than extracting the wrong
  project's session.

  Scope is `/session/last` alone. `/session/end` keys on the session UUID, and
  memory injection was never affected — the SessionStart hook receives Claude
  Code's own `cwd` rather than the shell's `$PWD`.

- **The SessionEnd hook no longer dies with `Hook cancelled` on every one-shot
  session.** `claude -p` and `claude update` both ended with
  `SessionEnd hook [...session-end.mjs] failed: Hook cancelled` in the terminal.
  Claude Code aborts SessionEnd hooks about 1.3–1.6s into its exit path
  (bisected with staged `sleep` hooks: 1.3s survives, 1.6s does not), and
  `/session/end` was blocking on a rescue reindex that measures ~1.55s — so the
  hook was killed just short of the finish line, every time.

  What was actually lost was the hook's own diagnostics, not any memory: the
  rescue reindex runs inside the **daemon** process, so killing the hook never
  cancelled it, and the session was being indexed all along (verified by
  querying the `sessions` row for an aborted one-shot run). The visible cost was
  a red error line on every headless invocation plus the permanent loss of
  whatever the hook printed to stderr — which is where its skip reasons and
  failure modes were reported.

  The hook now posts `{ sessionId, wait: false }`, and on a miss the endpoint
  starts the rescue without awaiting it, answering `202 { reindex: 'queued' }`.
  The indexing guarantee moves one step downstream rather than disappearing:
  `coalesceRescue` never drops a joiner, so the extraction wrapper's
  `/session/last` miss joins that same in-flight run and blocks for it — and the
  wrapper, not being a hook, has no abort window to lose. `wait` defaults to
  `true`, so manual callers and hooks from an older install keep the original
  blocking 200/404 contract.

---

## [0.9.0] — 2026-09-18

### Added

- **Extraction retries once when it produced nothing usable.** The silent-miss
  marker shipped in 0.6.0 could see the failure but did nothing about it, so a
  run that printed `recall_save(...)` as text instead of invoking the tool left
  its memories outside the database until somebody read the terminal. Re-running
  one such session against the **same model** produced four memories on the
  first attempt, which is what makes a retry worth spending: the failure is not
  a capability ceiling, it was simply never retried. One retry, never a loop —
  a second failure is a signal to surface, not something to keep paying for.

### Changed

- **Extraction runs on Sonnet 5 instead of Haiku 4.5**, in both the live
  wrapper and the backfill recovery script. The reason is memory quality, not
  reliability.

  Only the first 149 characters of a memory survive injection, so a memory that
  opens by narrating the problem arrives unactionable — `extraction-prompt.md`
  calls leading with the prescription its most important rule. Measured by blind
  review over 11 real transcripts and 86 memories, with the rubric fixed in
  writing before any data existed and the source revealed only after every
  verdict was recorded: **Haiku led with a prescription 56% of the time, Sonnet
  84%**. Paired per-transcript — the comparison that controls for one
  transcript simply being harder than another — Sonnet won 7 of the 9 where
  both produced output, averaging **+32 percentage points** (Wilcoxon
  p = 0.0273; p = 0.0068 counting a whole-batch miss as 0%).

  Reliability did **not** justify this and is not claimed as a reason: Haiku
  produced nothing at all on 2 of 10 transcripts against Sonnet's 0, but at that
  sample size the difference is not significant (Fisher p = 0.47), and the retry
  above catches both of those cases anyway.

  It costs 2.9× the wall time (927s → 2712s over 11 transcripts) and 2× the
  per-token price. Extraction runs after the session ends, in the foreground
  of the same terminal, which stays occupied until it finishes.

  Worth recording honestly: a first batch of 4 transcripts showed 44% vs 90%,
  and a second independent batch showed 65% vs 79% — not significant on its own
  (p = 0.34) at that sample size. The first batch was a favourable draw. The
  pooled and paired results are what this decision rests on, not that first
  table.

### Fixed

- **The extraction failure rate was being measured through a detector that saw
  about one failure in eight.** The existing marker only recognises one shape:
  the model printing the call syntax. The other shape — the model quietly doing
  nothing at all — is byte-identical in telemetry to a session that genuinely
  had nothing worth saving, which the code's own comment had said for months.

  Joining 257 clean runs against the database put numbers on it: 19 wrote
  nothing, and while 12 of those were thin or deleted transcripts where zero is
  the correct answer, **7 held 52–200KB of real content and saved nothing**. The
  marker had caught none of them. Extraction now queries how many
  `agent-inferred` memories the run actually wrote and reports a zero-write
  result on a substantial transcript as the suspected miss it is.

  Counting rule worth stating, because getting it wrong is what hid this:
  memories the user saved by hand mid-session are `explicit` and are **not**
  extraction output. Counting them made a broken run look successful.

  The database is opened read-only and the test suite asserts a write through
  that handle fails, rather than trusting the intent — this is the wrapper's
  first database access and ccRecall is read-only by contract. When the query
  cannot run at all (no `sqlite3`, no database, a locked one) the result is
  *unknown*, never zero: silence is not evidence of failure, and treating it as
  one would retry every session on a machine without `sqlite3`.

  Telemetry rows gain `retried`, `transcriptBytes` and `memoriesWritten` so the
  next person to measure this does not have to reconstruct it from the database.

---

## [0.8.2] — 2026-09-16

### Fixed

- **`backfill-extract.sh` could not be run as installed** — the command its own
  usage line gives was a permission error for anyone who installed from npm
  rather than cloning. The file is `100755` in the repository and shipped
  `-rw-r--r--`, because `pnpm publish` normalises modes in the tarball: paths
  declared in `bin` ship 755, everything else ships 644 regardless of what git
  records. The repository's own mode could never have fixed this. It is now a
  `bin` entry, **`ccmem-backfill`**, which is both what sets the mode and what
  puts it on `PATH` — so the recovery tool is now a command rather than a path
  to go hunting for inside `node_modules`.

  Being reached through a symlink is new for it, and it did not survive that:
  `dirname "${BASH_SOURCE[0]}"` on `~/.npm-global/bin/ccmem-backfill` lands in
  the bin directory, where the wrapper and prompt file it reads are not, and the
  script died at "wrapper not found". It now resolves the link chain first.
  Running it from a checkout — the only way it had ever been run — touches
  neither problem, which is why both survived until the package was installed.

---

## [0.8.1] — 2026-09-16

### Added

- **`scripts/backfill-extract.sh`, to recover the sessions already lost** — the
  fix below only protects sessions from here on. The ones that already failed
  are still recoverable: Claude Code keeps their transcripts, and this script
  re-runs extraction against them, feeding the prompt over stdin the same way
  the wrapper now does. `--from-log` reads `~/.ccrecall/extract.log.jsonl` and
  selects the sessions this bug killed, matching both wordings it produces —
  `argument too large` from a shim, `Argument list too long` from a Linux
  kernel. Matching only the first would quietly find nothing on the platform
  where the kernel enforces the limit itself, with no shim in sight.
  `--dry-run` resolves and reports without
  running anything, and a session that already holds memories is skipped
  unless `--force` says otherwise.

  It reports what it wrote by querying the database before and after, not by
  trusting the exit code: a clean exit with zero writes is the exact shape of
  the failure that hid #75 for months, and it is reported as a failure rather
  than read as success. The jq transcript filter is pulled out of the wrapper
  at runtime rather than copied, so the two cannot drift apart. Four sessions
  recovered on the first real run — 20 memories, every one of them flagged
  `agent-inferred`, so nothing written by hand could be overwritten.

### Fixed

- **A long session no longer silently extracts nothing** — post-session
  extraction handed the whole transcript to `claude -p` as one argv parameter,
  capped at 200,000 bytes. Two different ceilings sit below that cap, and which
  one you hit depends on where you run:
  - **On Linux, the kernel itself.** `execve` refuses any single argument over
    `MAX_ARG_STRLEN` — 32 pages, so 131,072 bytes where pages are 4 kB — with
    `E2BIG`. No terminal, wrapper or shim is involved — it reaches Linux users
    directly. The figure tracks page size rather than being fixed: at the usual
    4 kB the effective transcript budget was about 123,000 bytes against a cap
    that allowed 200,000, while a 64 kB page puts the ceiling at 2 MiB, well
    above the cap. Systems on larger pages — the default on some aarch64
    distributions — were therefore never affected.
  - **On macOS, a terminal that wraps `claude`.** macOS has no per-argument
    ceiling of its own (verified: a 900,000-byte argument passes, bounded only
    by `ARG_MAX` at 1,048,576), so plain macOS was never affected — but a
    terminal that installs its own `claude` shim can impose one. cmux caps a
    single argument at 122,880 bytes and returns 2 before Claude Code starts.

  Either way the run ended in 0 seconds having saved nothing — a total loss
  rather than a few missed memories, and an invisible one, because the only
  trace of the reason was the `stderr` field of a telemetry row nobody reads.
  The script's own `head -c 200000` cap sat well above both real ceilings, so
  the guard that existed could never fire. Three real sessions from one project
  show the shape: 151,344 and 135,675 bytes each lost everything, while 114,067
  bytes got through with 936 bytes to spare — this was never recently broken,
  sessions had simply been arriving just under a limit nobody knew was there.
  The prompt now travels over stdin, which neither ceiling applies to.
  `command claude` was never a defence: the shim sits on PATH, and `command`
  skips shell functions and aliases, not PATH entries. Sessions lost before
  this fix are not gone — Claude Code still holds their transcripts under
  `~/.claude/projects/`, so they can be re-extracted after the fact.
- **A failed extraction now says why, at the terminal** — it used to print
  `extraction exited with code 2` and stop there, leaving the actual reason
  reachable only by parsing `~/.ccrecall/extract.log.jsonl` by hand. The first
  line of stderr now travels with the exit code.

---

## [0.8.0] — 2026-09-12

### Added

- **An extracted memory can now name the message it came from** —
  `memories.message_id` was empty for all 1,639 rows, and the schema was never
  the reason: the column and the `recall_save` parameter both already existed.
  The extraction transcript headed every turn `--- human ---`, identical for
  all of them, so the model had nothing to point at. Headers now carry the
  message uuid (`--- human [<uuid>] ---`), the prompt asks for the uuid of the
  one message a memory came from, and the write path checks it against that
  session's real messages — a uuid the session does not hold is dropped and the
  memory is saved without it. Provenance is additive: never a gate on content.
  **What a stored citation does not claim is that the cited message proves the
  memory.** Nothing compares the two texts; the check is existence and session
  ownership only, and the prompt says so to the model as plainly as this says
  it to you. What it does buy is that a fabricated uuid cannot get in, which is
  the whole reason the column is worth filling — a provenance field that can
  hold invented values is worse than an empty one, because it reads as
  evidence. Costs ~40 bytes per transcript message (measured: +4.93% on a
  151-message session), taken off the tail of any session already at the 200KB
  transcript cap.
- **Memories now record who wrote them, and extraction can no longer overwrite
  what you wrote by hand** — automatic extraction and manual saves both enter
  through `recall_save`, so the write path had no way to tell them apart. A
  later extraction that picked the same `key` replaced the existing memory
  outright: content, type, confidence, and — because the upsert resets them —
  its access history and compression level too. `recall_save` takes an optional
  `origin` (`explicit` | `agent-inferred`, schema migration v26), and an
  `agent-inferred` save is refused against an existing `explicit` row. Every
  other combination keeps last-writer-wins, including `explicit` over
  `agent-inferred` — that is you correcting the extractor, and it promotes the
  row so a later extraction cannot undo the correction. A refused write still
  contributes a session id the row was missing; provenance is additive.
  Unlabelled writes default to `explicit`, the fail-safe direction: an
  extraction that forgets the parameter over-protects its own row instead of
  destroying yours. Existing rows are backfilled from `session_id` — a proxy,
  not a recovered label, and the migration says so.
- **A three-arm comparison harness for "did the memory actually help?"**
  (`evaluation/`, `pnpm eval:demo`) — every metric shipped so far measures
  retrieval: did the right row come back, did it reach the injection, was it
  surfaced more than once. None of them answers
  [#71](https://github.com/tznthou/ccRecall/issues/71). This runs the same
  question under three evidence conditions — the real retrieval path, a
  deliberately dumb bag-of-words baseline, and no memory at all — and compares
  them. The baseline is the load-bearing arm: beating "no memory" only shows
  that context beats no context, while beating a 15-line ranker is what would
  justify the ranking machinery. The answering callback receives only
  `{ question, evidence }`, so it cannot tell which arm it is in; each case
  loads its corpus into a database of its own and never opens the real store;
  and one case is unanswerable from its own corpus, so the suite has a floor
  that catches a metric drifting into measuring the model's prior knowledge.
  The demo runs offline against a stub model — no API key, no cost, and no
  claim about answer quality. **First result (n = 5, stub model): the dumb
  baseline is ahead, 0.600 vs 0.400.** Two known weaknesses account for it,
  paraphrase and spaceless CJK queries; five authored cases settle nothing, but
  the arms separate and the floor holds at zero.
### Fixed

- **`~/.ccrecall` and everything in it is now private to your account** — the
  directory holds the database (every memory, every session title) and
  telemetry whose rows carry `cwd`: your account name and every project you
  work on. Four call sites create it and only one passed a mode, so whichever
  ran first decided. In practice that was the session-start hook, which runs
  every time you open a session and passed none — leaving `0755` on a default
  install, or `0775` under the `umask 002` several distributions ship, a
  directory another local user can write into. The database file itself was
  `0644`: world-readable, 106MB of memories on the dogfood machine.

  All four creators now make the directory `0700`, and the database, the
  telemetry logs and integrity alerts are `0600`. **Existing installs are
  repaired, not just new ones** — `mkdirSync` leaves an existing directory's
  mode alone and the `mode` option on a file write only applies at creation, so
  without an explicit repair the fix would have reached nobody who already had
  ccRecall installed. The repair is deliberately limited to paths under
  `~/.ccrecall`: PR #94 tried re-moding a configurable path and turned a user's
  own project directory from `0755` into `0700`, and was reverted twice. A
  creator may choose the mode of a directory it makes; it may not re-mode one
  that was already there and is not ours.

  The failure was silent by construction — a directory back at `0755` raises no
  error, serves every query identically, and shows up in no diff. Only an
  assertion on the mode catches it, so each creator now has one. ([#95](https://github.com/tznthou/ccRecall/issues/95))

- **The token budget now prices what the hook actually writes** — the "under
  300 tokens" contract counted only `content`, not the `- ` prefix, the
  confidence suffix, the `[key: …]` handle, or the header and footer wrapped
  around the rows. Measured 2026-09-11 against the real hook with a
  corpus-shaped payload: the endpoint claimed 225 while the hook emitted
  **363**. Rows are now priced as rendered, chrome is reserved up front, and
  `totalTokenEstimate` reports the size of the whole emission rather than the
  rows alone. `DEFAULT_MAX_TOKENS` rises 300 → 400 and the mid-conversation
  budget 120 → 170 so the same number of memories still reaches the reader —
  **this buys no extra content, it stops the contract being a fiction.**
  End-to-end after the change: contract 400, endpoint claims 372, hook emits
  366, five rows delivered as before.
- **Mid-conversation recall no longer goes silent when one memory exceeds the
  whole budget** — a CJK memory costs about one token per character, so at the
  149-character cap a single one could exceed the budget and the caller
  received an empty list, indistinguishable from "nothing relevant". The first
  row is now trimmed to fit instead of dropped. The budget is still never
  exceeded, and a row that would trim to a meaningless sliver is dropped rather
  than emitted.
- **The SessionStart hook no longer pins the budget number.** It sent
  `maxTokens=300`, so an installed copy would have overridden a service that
  had since been upgraded. Budget policy belongs to the daemon, matching what
  the mid-conversation hook already did.

### Changed

- **Tier 0 cross-project selection is now project-specific** — the three
  startup slots that surface memories from *other* projects were ordered by
  `confidence DESC` first, so a handful of `confidence = 1.0` memories held
  them permanently while everything below 1.0 stayed unreachable no matter how
  relevant it was. None of the three sort keys was project-specific, so every
  project drew from one globally-ordered set: measured across 80 projects, the
  entire corpus produced just 32 distinct memories, and one single trio
  repeated across 15 of those projects.

  Ordering is now `relevance band → least-recently-injected → confidence`. The
  band scores a memory by the share of *its own* topics that intersect the
  current project, making it the first key that differs between projects. It
  is binary by design rather than a continuous score: a near-unique score per
  memory would leave rotation firing only on exact ties, trading a confidence
  monopoly for a relevance one. A rank floor admits the top
  `TIER0_RELEVANCE_MIN_POOL` by ratio even when none clears the threshold. That
  floor, not the threshold, is what selects for most of the corpus: 63 of the 80
  projects hold fewer memories above the ratio than the floor admits, and in 52
  of those the candidate pool is still larger than the floor, so the floor is
  doing the selecting rather than waving the whole pool through.

  Same measurement after the change: **74 distinct memories** across the corpus
  (2.3x), with the most repeated result set down from 15 projects to 6 — those 6
  are the projects whose candidate pool is empty, so the largest group actually
  sharing a trio is 4. Tier 0 latency moved 3.9ms → 6.9ms mean, slowest single
  project ~22ms, against the plan's 30ms Tier 0 budget.

  The band uses each memory's *share* of matched topics rather than the raw
  intersection count. A memory's topic count tracks its content length (Spearman
  +0.78 across the corpus), so ranking on the raw count would have re-created
  the length bias seen in L1. Normalising stops long memories winning on topic
  volume alone, but it does not make the band length-neutral: dividing by a
  length proxy inverts the correlation rather than cancelling it (median −0.53
  per project).

- **Extraction now leads with the prescription instead of the narrative** — a
  memory reaches a session as its first 149 characters, and the house style put
  the actionable part last: symptom, then root cause, then what to do about it.
  Across the 118 memories carrying an explicit prescription marker, 116 of them
  — **98.3%** — had that marker past the cut, at a median offset of 446
  characters, three times the cap. What arrived was a symptom report with the
  fix removed, which is why the same mistakes kept recurring while recall itself
  looked healthy. The extraction prompt now asks for the action in the opening
  sentence.

  Acceptance was deliberately not left to the measurement script, and that
  turned out to matter. The script looks for labels like `Mitigation:`, and a
  memory whose first sentence *is* the prescription has no reason to carry one,
  so the change reads as a regression under that instrument: 0 of 17 locatable
  rows inside the cap afterwards, against 1 of 54 before. Two blind human reads
  of 79 memories drawn from the same two windows — criteria fixed in advance,
  arms mixed and hidden until after labelling — found the opposite: **28 of 40
  after against 13 of 39 before**, Fisher exact p = 0.0016, with 23 of those 28
  carrying no marker anywhere in the text. About a third of memories still open
  with background; every one of those was checked by hand and does contain its
  prescription, just past the cut. That residue is a question about the cap, not
  about the prompt.

- **`scripts/l3-prescription-position.py` now measures actionability rather than
  labelling** — following the change above, the marker locator was the wrong
  instrument for the text it was reading. The new locator looks for an
  instruction that survives truncation, its verb list harvested from a frequency
  scan of the corpus rather than written from intuition. The marker locator is
  kept as a cross-check and printed alongside; when the two disagree in the
  direction described above, the script names the figure not to quote. Three
  flags come with it: `--test` (synthetic cases, touches no database),
  `--self-check` (scores the locator against human labels, reporting
  development-set and holdout numbers separately, because the locator was tuned
  while looking at the first draw — recall is 0.75 there and 0.48 on the draw
  labelled after it was frozen), and `--until` (bounds the window from above;
  without it a "before the change" run silently includes the arm it is meant to
  be the control for). Nine defects found by a later review of this work are
  recorded in #117 and are deliberately not fixed here.

## [0.7.2] — 2026-08-18

### Fixed

- **Extraction stdout capture was never deleted when `rm` is aliased** — the
  wrapper is sourced into the user's interactive shell, so its three bare
  `rm -f --` calls resolved through the user's aliases; a trash-style alias
  that rejects `--` had been failing all three silently since #66, leaving
  the raw model stdout on disk until the 60-minute age sweep instead of the
  intended one second. All three sites now use `command rm`, matching the
  existing `command claude` guard. Regression tests run the shipped lines
  under a real interactive zsh with a hostile alias in scope, exercising
  both expansion paths separately — parse-time on source, and alias
  expansion at the moment a trap fires. (#99)
- **`recall_query` told callers to widen the query while the implementation
  narrowed it** — the tool description asks for "MORE terms rather than
  fewer", on the premise that terms are OR-joined and BM25 discriminates by
  how many of them a document matches. `queryMemories` quoted each term and
  joined them with spaces, which FTS5 reads as implicit AND, so extra terms
  shrank the result set instead of widening it: a seven-term query returned
  zero rows while the same terms OR-joined returned the correct memory at
  rank 1. The failure surfaced as `No memories found` — indistinguishable
  from the memory not existing, so it read as absence rather than breakage.
  `queryMemories` now OR-joins its terms. `searchSessions` keeps AND on
  purpose: a session search narrows a known corpus, while recall widens an
  unknown one, and sharing one joiner between them was the original mistake.
  Per-term quoting is untouched, so operator injection stays blocked, and the
  short-token LIKE fallback still ANDs. The description's claim that "CJK
  queries return nothing" was also wrong and is corrected — the trigram
  tokenizer cannot index any term under three characters, in any language.
  (#101)

## [0.7.1] — 2026-08-10

### Changed

- **`recall_query` tool description misstated its own scope** — it claimed
  "project-aware ranking" and coverage "across sessions and projects", but the
  filter is a hard project scope: memories from other projects are not in the
  result set at all. A model reading the old description had no way to tell
  "no memories found" (nothing here) from "no memories reachable" (blocked by
  the filter), so an empty result read as evidence that the knowledge did not
  exist. The description now states the scope plainly, adds trigger conditions
  for cases where nobody brings up the past (before committing to an
  architectural pattern or a dependency), and documents query phrasing: give
  more terms rather than fewer (the index is trigram + BM25, which
  discriminates by matched term count), avoid `AND`, translate concepts to
  English (CJK queries return nothing), and search a pattern's general name
  rather than this project's own nouns. Measured on 180 cross-project pairs
  built from repeat-discovery records; local recall telemetry shows 66% of
  real `recall_query` calls returned zero hits.

### Fixed

- **The telemetry log guard leaked, and could be bypassed, in three ways** —
  the guard shipped with #89 creates `extract.log.jsonl` `0600` and repairs an
  existing one. Three holes in it are closed here.

  Its creation step was the single line without `2>/dev/null`, so when the log
  could not be secured, the shell's redirection error named the full path on
  stderr: exactly the account and project names the mode withholds. Failing
  quietly is the contract — the caller decides what, if anything, to say.

  A directory another local user can write into lets them pre-plant a symlink
  at the log's path, which both the `chmod` and the append then follow — the
  guard would report success while changing a victim file's mode and appending
  the user's `cwd` into it. The guard now rejects a log that is a symlink, and
  one that is not a regular file. This **narrows** that window rather than
  closing it: the test, the `chmod` and the append are separate pathname
  resolutions, so an attacker who can write the directory can still win the
  race by planting between them. Closing it properly needs
  `open(O_NOFOLLOW|O_APPEND)` plus `fchmod` on the one descriptor, which shell
  cannot express — the real remedy is the directory not being writable by
  anyone else.

  Every directory this file creates now starts at `0700`, on both paths
  through the wrapper: the extraction path creates it around ninety lines
  before the telemetry append, and `mkdir -p` does not touch an existing
  directory, so guarding only the later one left the same function producing
  `0700` on an early skip and `0755` otherwise.

  A directory that already exists is **not** re-moded, which leaves the
  underlying exposure open on installs that already have one. `~/.ccrecall` is
  also created on the TypeScript side without an explicit mode
  (`src/core/database.ts`, `src/core/integrity-monitor.ts`; only
  `src/core/recall-telemetry.ts` passes `0o700`), and whichever creator runs
  first sets it — typically `0755`, or `0775` where `umask 002` is configured.
  Both ways of repairing it were implemented here and reverted during review.
  Re-moding silently changed directories ccRecall does not own: with a
  relative `CCRECALL_EXTRACT_LOG` the parent is the working directory, and a
  project directory went from `0755` to `0700`. Refusing to use a
  group-writable directory dropped every telemetry row, permanently and with
  no message, on any machine whose umask is `002` — the user-private-group
  default on several distributions. Repairing an existing directory belongs
  with the creators listed above; that fix is tracked separately.

  Both call sites end in `|| :`. They previously sat in an `if` condition,
  which `errexit` exempts; a bare command is not exempt, so under `set -e` a
  dropped telemetry row would have replaced Claude's exit status — and closed
  an interactive shell that had `errexit` set.

  Each of the two write sites paired its own guard with its own redirect, so
  staying secure depended on every future caller remembering to. They now go
  through a single `_ccrecall_log_append`, because permissions belong to the
  file rather than to the call site: one unguarded append under a permissive
  umask re-creates the log `0644` and every other writer inherits it.

  All of this is now pinned by tests, since a log that drifts back to `0644`
  raises no error and looks identical in every telemetry query. Each of the
  guard's three steps has its failure exercised for real rather than asserted
  structurally, and the silence contract is checked under zsh as well — the
  shell that actually sources this wrapper.

- **`cwd` → `project_id` encoding drift silenced whole projects** (#89) —
  Claude Code names each folder under `~/.claude/projects/` by replacing every
  character outside `[A-Za-z0-9]` with `-`. ccRecall replaced only `/`, so any
  working directory containing a space, a dot, an underscore or CJK addressed
  a directory that does not exist. Nothing errored: `/session/last` returned
  404, which is indistinguishable from "no session indexed yet", so the
  extraction wrapper read an empty `sessionId` and skipped with reason
  `no-session-id` — the same string four unrelated causes already produce.
  An affected project accumulated zero memories indefinitely while its hooks
  fired normally on every prompt.

  Measured against every project directory on a dogfood machine that carried a
  recoverable `cwd`: char-wise reproduced 24/24 directory names, the old
  slash-only rule 21/24. The three misses were a space, a dot and CJK. On that
  machine one actively used project had 26 indexed sessions, 16 consecutive
  extraction skips and zero memories.

  Two consequences worth naming. The database held **no** malformed
  `project_id` values, which looked like health and was the opposite — the
  bad keys could never be written in the first place. And the encoding is
  Claude Code's, not ours, so it is now pinned by regression tests
  (space / CJK / `.` / `_`) that assert char-wise explicitly: a byte-wise
  implementation, which is what BSD `sed` and `tr` give you, emits three
  dashes per CJK character.

  The wrapper no longer derives the id at all. `/session/last` returns the id
  the indexer read off disk and the wrapper uses it verbatim, which removes a
  shell-side implementation rather than adding a correct one. Skip rows in
  `extract.log.jsonl` now also carry `cwd`, the one fact that survives when
  the lookup never lands — it is what made this diagnosable. That log is now
  created `0600` and an existing one is repaired before each append: it
  discloses the account name and every project name worked on, and a log first
  created under a permissive umask lands at `0644`. Both write paths go through
  the same guard, since the mode belongs to the file rather than to the call
  site — securing one path would have secured neither, as whichever runs first
  decides the mode. If the log cannot be secured the row is dropped; losing
  telemetry is cheaper than leaking paths.

  The fifth entry point is the MCP `projectId` argument, which a model derives
  itself — no code change reaches it. Its description previously illustrated
  only a slash-separated path, so a model following it produced the same wrong
  id for any cwd with a space. It now states the character rule and uses an
  example that contains a space.

- **English function words ran the topic index** (#84, direction 3) — the
  English half of `STOPWORDS` held ~21 words while the CJK half held 56, so
  `when` was the single most frequent key in the entire table at 244 memories,
  and six of the top twelve keys were stopwords. Measured against a common
  stopword set: 133 distinct stopwords covering 2,224 of 24,047 topic rows
  (9.2%). This is not tidiness — every topic-driven path matches on this table
  (Tier 0 startup selection, `recall_context`, L1 mid-conversation recall), so a
  key held by 244 memories produces spurious matches in all three.

  Same discipline as the CJK pass in #80: pure function words only. Terms that
  read as generic but carry meaning in this domain are deliberately excluded —
  `code`, `session`, `memory`, `files`, `pattern`, `state`, `check`, `run` and
  `zero` all stay. A regression test pins both directions so a later "just add
  more common words" pass cannot quietly strip meaning. Verified before landing:
  567 memories lose at least one topic, **none go empty**, so nothing drops out
  of `knowledge_map` or becomes unreachable by topic-driven selection.

  **Existing databases need `rebuildMemoryTopics()`.** `backfillMemoryTopics()`
  filters on `NOT IN memory_topics` and will process nothing here — the same
  trap recorded in #80. Directions 1 and 2 of #84 (the `session_topics` /
  `memory_topics` vocabulary mismatch) are a design decision and remain open.

- **`scripts/usefulness-report.sql` counted two injection sources as one**
  (#82) — the COVERAGE block read `FROM injection_log` with no source filter,
  so `COUNT(DISTINCT memory_id)` merged startup injections with the `prompt`
  rows that v0.6.0's mid-conversation recall began writing to the same table.
  The same block reported lifetime span for a figure that only means something
  over a recent window. It is now two tables grouped by source — one lifetime,
  one rolling 7-day window rather than hardcoded dates. Per-source rows do not
  sum: a memory injected by two sources is distinct within each.

---

## [0.7.0] — 2026-08-03

91.5% of CJK topics were singletons (Latin: 52.1%) because the extractor could
only split Han runs on punctuation: an unpunctuated run over the length cap
was dropped outright, and a punctuated one produced glued clause fragments
(`否開始作用`) that no other text would ever reproduce. Both the write side
and the query side were minting keys nothing could match.

### Added

- **Dictionary-based CJK word segmentation** (#80) — pure-Han tokens now pass
  through `Intl.Segmenter('zh-TW')`. Latin is deliberately NOT routed through
  the segmenter: ICU splits `better-sqlite3` into `better`/`sqlite3`, which
  would invalidate the ~97% of the index that is Latin.
- **small-icu guard** — on builds without full ICU data (e.g. Fedora's
  `nodejs` without `nodejs-full-i18n`), constructing a segmenter is a SIGSEGV,
  not a catchable exception ([nodejs/node#51752](https://github.com/nodejs/node/issues/51752)),
  and this module loads at daemon import time. `process.config.variables.icu_small`
  is checked before the segmenter is ever constructed; such builds degrade to
  the legacy splitter. `SEGMENTER_OK` is exported so CI can assert the runtime
  really does dictionary segmentation instead of silently falling back.
- **`rebuildMemoryTopics()`** — recomputes `memory_topics` for every memory,
  including ones that already have rows. `backfillMemoryTopics()` filters on
  `NOT IN memory_topics`, so once the corpus is backfilled it processes
  nothing — useless as a migration path when the extractor itself changes.
  `scripts/backfill-memory-topics.ts` gains `--rebuild` with a dry-run
  projection of the before/after topic counts.
- **Expanded CJK stopword list** — the segmenter now emits particles and
  function words as their own tokens, so pure function words (`是否`, `因此`,
  `目前`, …) are filtered. Deliberately conservative: terms that carry project
  meaning stay even when they look generic.

## [0.6.0] — 2026-08-02

Memories were only ever offered at second zero. A session could run for hours
and turn to any subject without the store being consulted again, which is why
`recall_query` accounted for well under 1% of all memory surfacing. This
release adds a second trigger point, makes injected excerpts fetchable, and
makes a long-standing extraction failure visible.

### Added

- **Mid-conversation recall** — a new `UserPromptSubmit` hook
  (`hooks/user-prompt-submit.mjs`) backed by `GET /memory/prompt`. It extracts
  topics from the prompt and surfaces related memories mid-session.

  Deliberately restrained, because injected context accumulates in the
  conversation rather than being replaced
  ([claude-code#40216](https://github.com/anthropics/claude-code/issues/40216)) —
  every injection is permanent weight. It skips short prompts and slash
  commands with no network call, suppresses memories already surfaced in the
  session, stops after 8 memories per session, times out at 300ms, and fails
  open on any error. Measured at ~40ms end to end against a 742-memory store.
  Set `CCRECALL_PROMPT_RECALL=off` to disable it.

  Ranking is inverse document frequency over topics, scoped per project and
  normalised by each memory's own topic count — without that normalisation
  long memories outrank everything regardless of subject, which is the same
  length bias that skews startup selection.

- **Injected memories now carry their key.** Startup lines are ~150-character
  excerpts of memories averaging far more, and the cut usually lands before
  the conclusion. The key travels through the API and renders as a handle, so
  a truncated line can be read in full with `recall_query`. The footer now
  says the lines are excerpts instead of reporting only how many memories
  exist, which read as though the shown ones were whole.

- **Extraction silent-miss detection.** The extraction model sometimes prints
  `recall_save(...)` as text instead of invoking the tool: the run exits 0
  with empty stderr and writes nothing, indistinguishable in telemetry from a
  session with nothing worth saving. The wrapper now counts printed call
  syntax into a new `recallSaveTextCount` telemetry field (a count only — no
  captured content reaches the log) and warns at the terminal on a clean exit
  that produced them.

### Changed

- **`ccmem install-hooks` now registers three hooks**, adding
  `UserPromptSubmit` to `SessionStart` and `SessionEnd`. Re-running install on
  an existing setup will add it. Unlike the other two, this one runs on every
  prompt — see `hooks/README.md` for the restraint notes and the kill switch.

## [0.5.6] — 2026-07-26

### Changed

- **`/health` field `sessionCount` renamed to `mainSessionCount`** — the value
  has always counted main sessions only (subagent sessions are excluded), so
  the old name read like the full sessions-table count when it wasn't. Update
  the field name if you script against `/health`.

### Added

- **SessionEnd hook logs its harvest decision to stderr** — skips (resume /
  missing session_id) and harvest starts now log the hook `reason`, so the
  reason distribution can be aggregated when diagnosing harvest misses.
  Previously skips were silent, making misses undiagnosable.

## [0.5.5] — 2026-07-24

### Changed

- **Tier 0 startup injection now rotates** (#71 Phase B) — Tier 0 ordering was
  purely static, so the same three memories occupied the startup injection
  slots every session. An injection_log subquery is now the second sort key:
  confidence DESC, then least-recently-injected first (never injected = top
  priority), then created_at DESC.

### Added

- **`scripts/usefulness-report.sql`** — topic-overlap analysis (#71 S1) with a
  data quality gate, overlap distribution, per-source breakdown, and the
  top-10 most-injected memories.

## [0.5.4] — 2026-07-23

### Added

- **injection_log** (#71 Phase A) — migration v25 adds an `injection_log`
  table recording every memory `touch()` with its source (startup / query /
  recall_query / recall_context) and optional session_id, enabling usefulness
  attribution. The SessionStart hook now passes session_id to
  `/memory/startup`; sessionId is normalized server-side (empty string →
  null); INSERT OR IGNORE keeps logging FK-safe for nonexistent memory IDs.

## [0.5.3] — 2026-07-23

### Changed

- **Topic extraction now preserves CJK characters** — `normalizeTopicKey` uses
  `\p{Script=Han}` (Unicode property escape) instead of stripping all non-ASCII.
  Chinese terms like 砍刀場, 版本, 驗證 now appear as topic keys in the knowledge
  map. Content extraction splits on Chinese punctuation and common grammatical
  particles (的/了/是/在) for lightweight phrase segmentation without external
  dependencies. CJK stopwords (~32 entries) filter noise; pure-Han runs over 6
  characters are skipped (FTS5 trigram covers those). Production validation:
  772 CJK topics from 0, 1.09× total count increase.

### Fixed

- **`rebuildKnowledgeMap` dropped session-less memories** — the memory_topics
  branch used INNER JOIN on sessions, silently excluding all `recall_save`
  memories (14% of total). Changed to LEFT JOIN with
  `COALESCE(s.project_id, m.project_id)` fallback.
- **`getMemoriesByTopics` had the same INNER JOIN gap** — topic-based retrieval
  now matches the rebuild path, so session-less memories are both counted and
  retrievable. (PTA cross-source finding: Simplify + Security independently
  flagged this.)

### Upgrade guide

**Only relevant if your memories contain CJK text** (Chinese, Japanese kanji,
or Korean hanja). English-only users need no action — the upgrade is seamless.

The new CJK-aware extractor only affects memories written **after** upgrading.
To backfill CJK topics for existing memories, run this once after upgrading.
Neither command below works from the installed npm package: run them in a clone
of this repository, checked out at the version you installed, after
`pnpm install`.

```sh
pnpm tsx scripts/backfill-memory-topics.ts
```

This script skips memories that already have topics, so it won't re-extract
existing CJK topics on its own. If you upgraded from ≤ 0.5.2 and want CJK
topics for older memories, use the one-liner below to add them (safe to run
multiple times — duplicates are ignored):

```sh
npx tsx -e "
  import {Database} from './src/core/database.js';
  import {extractTopicsFromContent} from './src/core/topic-extractor.js';
  const db = new Database(require('os').homedir()+'/.ccrecall/ccrecall.db');
  const mems = db.rawAll('SELECT id,content,project_id,session_id FROM memories');
  let n = 0;
  for (const m of mems) {
    const cjk = extractTopicsFromContent(m.content).filter(t => /\p{Script=Han}/u.test(t));
    if (!cjk.length) continue;
    const pid = m.project_id || '';
    if (!pid) continue;
    for (const t of cjk) {
      try { db.rawExec(\`INSERT OR IGNORE INTO memory_topics VALUES (\${m.id},'\${t}','\${pid}')\`); n++; } catch {}
    }
  }
  const projects = db.rawAll('SELECT id FROM projects');
  for (const p of projects) db.rebuildKnowledgeMap(p.id);
  console.log(n + ' CJK topic entries added');
  db.close();
"
```

## [0.5.2] — 2026-07-23

### Changed

- **Recall ranking blends FTS relevance and confidence multiplicatively** —
  `recall_query` previously sorted by effective confidence first, with FTS rank
  as a tiebreaker; a fresh but loosely matching memory could outrank an older
  exact match. The new formula `(-rank) * sqrt(EC)` weights both signals
  together, so a strong text match on a moderately decayed memory beats a weak
  match on a fresh one. Same API shape, better ordering.

- **Half-life grows logarithmically beyond 4 accesses** — access counts 1–4
  still produce 14–35 day half-lives (identical to v0.5.1). Beyond that,
  half-life follows `7 + 7 · (min(k,4) + 2.5 · ln(1 + max(0, k−4)))` instead
  of capping flat at 35 days. k=10 → ~69 d, k=50 → ~102 d, k=302 → ~135 d.
  Frequently accessed memories decay slower without becoming immortal.

- Age days clamped to `MAX(0, ...)` to handle future-dated timestamps from
  clock drift or manual edits.

## [0.5.0] — 2026-07-16

The knife-field release. A 2026-06-10 audit delivered the verdict this release
executes: the journal pipeline recorded **zero promotions in its entire
history** (177 pending entries = a dead-letter queue), 8 of 13 HTTP endpoints
had no callers, and 65% of the database fed a bookkeeping table. Everything
dead is now gone, in one breaking cut. What remains is the pipeline that
actually runs: post-session extraction → keyed memories → startup injection /
MCP recall.

### Removed (breaking)

- **The journal pipeline, whole** — `session_journal` table, the
  `/journal/promote`, `/journal/pending`, `/journal/reject` endpoints, the
  `ccmem promote` / `ccmem reject` CLI, the decay sweep, and the trust
  two-tier write path (v0.3.0). Auto-harvest into a review queue never earned
  a single promotion; post-session extraction (v0.4.1) writes reviewed,
  deduplicated memories directly and made the queue obsolete.
- **The rule scorer and outcome harvester** — `outcome-scorer.ts`,
  `outcome-extractor.ts`, the summarizer harvest branch, and
  `sessions.harvest_text`. These existed to feed the journal.
- **`session_checkpoints`** table and `POST /session/checkpoint` (no caller).
- **`GET /metacognition/check`** — the knowledge map lives on; MCP
  `recall_context` remains its query surface.
- **`GET /lint/warnings`** and `lint.ts` (no caller).
- **`POST /memory/save`** — MCP `recall_save` writes via the database
  directly; the HTTP mirror had no remaining caller.
- **`GET /memory/context`** — was a stub returning empty fields since day one.

### Changed (breaking)

- **`POST /session/end`** no longer harvests. It now does exactly one thing:
  confirm the just-ended session is indexed (running the rescue reindex on a
  miss — the #55 fix chain is untouched). Response no longer carries
  `journalSaved` / `dryRun`. The v0.4.x SessionEnd hook is fully compatible.
- **`GET /health`** no longer reports `journalPendingCount`.
- **`message_uuids` rebuilt as dual 64-bit hashes** (migration v24). The
  replay-dedup registry stored 400k UUIDs as 36-char TEXT across three
  b-trees — 73.6MB, 65% of the whole database. Each uuid/session id is now
  the first 8 bytes of its SHA-256 as a signed integer; `uuid_hash` doubles
  as the rowid, so the primary key costs nothing. Same table: 17.3MB.
  Collision odds at 400k rows ≈ 4×10⁻⁹, and the worst case is one replayed
  message being skipped — an acceptable trade for a 56MB saving.

### Upgrade guide

Migration v24 runs automatically on first start (single transaction; a
failure rolls back to v23 untouched). Verified against a production snapshot:
~1s for 400k rows, zero loss. Two manual steps:

1. **Before upgrading**, snapshot your DB (one-liner insurance):
   `cp ~/.ccrecall/ccrecall.db ~/.ccrecall/ccrecall.db.bak-v0.4.8`
2. **After upgrading**, reclaim the freed space manually:
   `sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'`
   (114MB → 42MB measured). ccRecall never auto-VACUUMs — on a large DB it
   can freeze the daemon for minutes (the v20 lesson). Skipping this is
   harmless: SQLite reuses the freed pages; the file just stays big.

To downgrade, reinstall `@tznthou/ccrecall@0.4.8` and restore the backup —
the v24 schema is not readable by older code.

## [0.4.8] — 2026-07-16

### Fixed

- **Post-session extraction silently skipped ~1 in 5 sessions (`no-session-id`)** —
  the extraction wrapper piped `/session/last`'s JSON response through `echo`,
  and zsh's `echo` expands escape sequences by default: any session title
  containing a JSON-escaped `\n` (a multi-line first prompt — 21.5% of all
  indexed sessions) turned into invalid JSON before reaching `jq`. The parse
  error was swallowed by `2>/dev/null`, `session_id` stayed empty, and
  extraction was skipped. A one-week probe closed the case: all 39 daemon
  responses were HTTP 200 with correct payloads, so the mangling was entirely
  client-side — this also retires the earlier "daemon 404" theory. The wrapper
  now pipes through `printf '%s'`, which is byte-exact. Note the wrapper lives
  in `scripts/` (sourced from your shell rc, not part of the npm package):
  pull and restart your shell to pick it up. (#63)
- **`/session/last` could return a subagent instead of the just-closed
  session** — a subagent's `sessions` row can briefly exist while its
  `subagent_sessions` registry row is absent (observed live 2026-07-13), so
  the `NOT IN` exclusion failed and the endpoint returned `<parent>/agent-…`.
  The wrapper's UUID check rejects that shape, producing the same silent
  skip. `getLastSession` now filters on id shape directly — composite ids are
  never main sessions — so correctness no longer depends on registry timing.
  Archived rows (JSONL gone from disk) are excluded too. (#63)

### Documentation

- Architecture diagram corrected: the MCP server opens SQLite directly via
  WAL — it never sat behind the HTTP API. Arrows now follow call direction,
  and the watcher + extraction wrapper join the picture. A session-lifecycle
  sequence diagram is new, covering both timing-sensitive ends (startup
  injection, post-session extraction) including the `notBefore` gate and the
  subagent filter. (#63)

## [0.4.7] — 2026-07-05

### Fixed

- **Compression collapsed sibling memories into identical duplicates** — when
  compressing a session-backed memory, the pipeline rewrites its content from
  the owning session's `summary_text` (L1) or `intent_text` (L2). That summary
  describes the *whole session*, so when one session had produced several
  memories — the common case since post-session extraction (86% of
  memory-bearing sessions hold more than one) — every sibling was rewritten to
  the same session-wide string. Distinct distilled facts collapsed into
  byte-identical copies, and since compression updates in place, the originals
  were unrecoverable from the database (23 rows across 7 sessions confirmed in
  production). The pipeline now only adopts the session summary when the memory
  is the session's *only* memory; siblings fall back to truncating their own
  content, which keeps them distinct. Memories whose source transcript still
  exists can be rebuilt by re-running extraction on that session.

## [0.4.6] — 2026-07-04

### Fixed

- **Post-session extraction skipped — or extracted the wrong session — right
  after session close** — the wrapper queries `/session/last` within seconds of
  close, racing the indexer. The race has two faces: with no other session
  indexed, the endpoint 404s and extraction is skipped (`no-session-id` skips
  reached 24% of runs in the week before the fix); with an older session
  present, the endpoint returned *that* one — its memories were extracted
  again while the fresh session was silently missed (six duplicate extractions
  found in telemetry). `/session/last` now runs the same rescue-reindex-and-
  retry that `/session/end` already had, and the wrapper passes
  `notBefore=<its launch time>` so a session that ended before launch counts
  as a miss instead of being returned. `endedAt` (not `startedAt`) anchors the
  staleness check, so resumed sessions — old start, fresh messages — pass.
  Concurrent rescues from both endpoints coalesce onto one indexer run instead
  of stacking full scans.

### Security

- **Far-future `notBefore` values are clamped** — a spoofed timestamp like
  `9999-01-01` would mark every session permanently stale and force a full
  reindex per request (a local DoS amplifier: coalescing merges concurrent
  runs, not sequential ones). Values beyond a 60-second clock-skew allowance
  are ignored; the wrapper only ever sends its launch time.

## [0.4.5] — 2026-06-27

### Fixed

- **Post-session extraction printed Haiku's stray output to the terminal** —
  Haiku is prompted to emit no text (only `recall_save` tool calls carry the
  result), but small models occasionally print a stray summary that can drift to
  an unrelated language — a Korean report was observed. The wrapper had been
  streaming Haiku's stdout to the terminal via `exec 3>&1` fd juggling; it now
  discards stdout entirely (`2>&1 1>/dev/null`) and shows only its own status
  lines. No memories were ever corrupted — the stray output never reached the
  database.

### Security

- **Stdout is no longer logged, and the stderr scrub was broadened.** An interim
  version of the fix above captured stdout into the telemetry log; review found
  that if the model echoed transcript content, session secrets could be retained
  there past the `sk-ant-`-only scrub, so stdout is now discarded rather than
  logged. The stderr scrub was also widened from `sk-ant-` to also cover common
  OpenAI (`sk-proj-`), GitHub (`ghp_` / `github_pat_`), and AWS (`AKIA`) token
  prefixes.

## [0.4.4] — 2026-06-20

### Fixed

- **Post-session extraction false-aborted with "Exceeded USD budget (0.1)"** —
  `--max-budget-usd` gates on API-equivalent cost, but with no `ANTHROPIC_API_KEY`
  set, `claude -p` runs on the Pro/Max subscription quota and never actually
  charges, so the flag killed runs that had already written their memories. The
  cap now applies only under API-key billing (default `0.50`, overridable via
  `CCRECALL_EXTRACT_MAX_BUDGET_USD`). The `claude -c` continue fallback — which
  reloaded the full session and burned quota for frequently-zero output — is
  replaced by a skip with a logged `reason`.

- **`extraction-prompt.md` was never read under zsh** — `CCRECALL_SCRIPT_DIR`
  resolved via `BASH_SOURCE[0]`, which is empty under zsh, so it fell back to
  `$PWD` and the prompt file was silently never found (the inline fallback prompt
  was used instead). Now resolved via zsh's `%x` prompt expansion when running
  under zsh.

### Security

- Redact `sk-ant-*` API keys from captured extraction stderr before it reaches
  the telemetry log.
- Mark the session transcript as untrusted data in the extraction prompt, to
  blunt prompt injection that could drive runaway `recall_save` calls.

### Changed

- Extraction stderr is now captured into the telemetry log (as valid JSONL)
  instead of discarded via `2>/dev/null`.
- Each saved memory now carries its origin session ID for traceability.

## [0.4.3] — 2026-06-17

### Fixed

- **Integrity monitor false-positive "malformed FTS5" alerts** — the periodic
  `PRAGMA integrity_check` ran on the daemon's long-lived connection, which could
  report a transient "malformed inverted index for FTS5 table" on healthy
  on-disk data (an external-content FTS5 quirk under a long-held connection). The
  check now runs on a fresh read-only connection each tick, eliminating the false
  alarms. On-disk data was verified healthy throughout.

## [0.4.2] — 2026-06-06

### Fixed

- **Post-session extraction "Prompt is too long" on long sessions** — replaced
  `claude -c` (loads full conversation history) with JSONL text-only extraction.
  Only human and assistant text messages are extracted (~98% smaller than raw
  JSONL), eliminating context overflow for sessions of any length. Includes
  UUID validation on session IDs, lenient JSONL parsing (`fromjson?`), and
  UTF-8 safe truncation.

- **Extraction agent producing conversational output** — strengthened the
  extraction prompt to declare non-interactive pipeline mode. The agent now
  only calls `recall_save` without producing summaries, questions, or
  next-step suggestions that no human would read.

## [0.4.1] — 2026-06-05

### Added

- **Key-based upsert for `recall_save`** — new optional `key` parameter (stable
  hyphenated slug). Saving with the same `(projectId, key)` updates the existing
  memory instead of creating a duplicate. Upsert resets access count and
  compression metadata so updated content re-enters the recall pool fresh.
  Migration v23 adds the `key` column with a partial unique index.

- **Auto topic extraction on `recall_save`** — every saved memory now
  automatically gets `memory_topics` entries extracted from its content.
  Prerequisite for Phase 3 cross-project topic-intersecting retrieval.

- **`GET /session/last?cwd=...` endpoint** — returns the most recent session's
  metadata (sessionId, projectId, title, timestamps) for a given project path.
  Used by the post-session extraction wrapper to resolve session context.

- **Post-session memory extraction pipeline** — structured Haiku extraction
  prompt (`scripts/extraction-prompt.md`) with triage/extract rules, scope
  determination, key slug generation, and sanitization directives. Shell
  wrapper template (`scripts/post-session-extract.sh`) with daemon health check,
  `/session/last` API call, and jq-based telemetry logging.

- **`getLastSession(projectId)` database method** — `LIMIT 1` variant of
  `getSessions` to avoid materializing the full session list.

- **Cross-project memory visibility (Tier 0)** — `getStartupMemories` now
  surfaces memories from other projects via topic intersection. If Project B's
  `knowledge_map` shares topics with a memory in Project A, that memory appears
  in Project B's startup injection (max 3 rows, confidence ≥ 0.8 gate).
  Global memories (`project_id = NULL`) also surface when topics match.

- **`backfillMemoryTopics()` + `cleanOrphanedMemoryTopics()`** — database
  methods for one-off migration of existing memories. Backfill extracts topics
  from content; orphan cleanup removes `memory_topics` rows referencing deleted
  memories. One-off script: `scripts/backfill-memory-topics.ts`.

### Changed

- `recall_query` tool description updated from "project-scoped long-term
  memory store" to "user-scoped memory store with project-aware ranking" —
  reflects the new cross-project visibility.

- `recall_save` tool description updated for cross-project guidance: "Omit
  projectId for knowledge reusable across all projects" and key slug
  documentation.

- `Memory` interface and all SELECT queries now include the `key` field.

- `getStartupMemories` Tier 1 now passes a reduced LIMIT (subtracting Tier 0
  consumed slots) for consistency with Tier 2.

## [0.4.0] — 2026-06-03

### Changed

- **SessionStart default strategy switched from `legacy` to `startup-v1`.**
  The legacy strategy matched memories by project-name keyword via FTS, causing
  an echo chamber where the same 4-5 keyword-matching memories surfaced every
  session. `startup-v1` prioritizes cold (never-accessed) memories first, then
  fills with recent/high-confidence ones — breaking the echo chamber and surfacing
  previously buried knowledge. The new formatter shows a pointer hint
  ("N memories available — use recall_query to search more") instead of the old
  "matched via project keyword" footer. Legacy remains available via
  `CCRECALL_SESSION_START_STRATEGY=legacy`.

- **`recall_save` tool description repositioned as the primary write path.**
  Description now includes concrete "WHEN TO SAVE" scenarios, self-contained
  memory writing guidance (include WHY, use concrete details, avoid pronouns),
  and a cold-start hint (empty recall_query results suggest saving findings).

- **`recall_query` tool description adds a sufficiency hint.**
  When results are sparse, the response now suggests trying different keywords
  or more specific terms.

### Fixed

- **Global memories (project_id=NULL) now included in scoped startup queries.**
  (Included from [0.3.4] PR #44 — first deployment in this release.)

## [0.3.4] — 2026-05-24

### Fixed

- **`recall_query` searched across all projects instead of the current one.**
  The MCP `recall_query` tool called `db.queryMemories(query, limit)` without a
  `projectId`, hitting the no-filter branch — a query in project A could surface
  project B's memories. `recall_query` predated the `project_id` mechanism
  (phase-4b) and was missed when query handlers were wired for scoping
  (phase-4c); `recall_context`, `recall_save`, and the HTTP `/memory/query`
  route all already scoped correctly. Cross-project visibility was an explicit
  early-development non-goal. Fix: `recall_query` now takes a required
  `projectId` (mirroring `recall_context`), threaded into `db.queryMemories` and
  `appendRecallTelemetry` (the telemetry `projectId` was previously hardcoded
  `null`, which also broke per-project grouping). Cross-project isolation test
  added in `tests/mcp.test.ts`.

### Notes

- Cross-project "accidental hits" disappear with this fix, so cold-rate figures
  in the 6/04 hit-rate window may rise. The prior baseline was inflated by the
  bug — post-fix numbers reflect true project-scoped recall and should be read
  that way.
- `projectId` is client-supplied (derived from cwd), same as the other MCP
  tools. Whether to move to server-side project binding is tracked in #41 for
  if/when the threat model expands beyond local single-machine use.

---

## [0.3.3] — 2026-05-22

### Fixed

- **`recall_query` MCP path missed telemetry instrumentation.** v0.3.2 added
  `appendRecallTelemetry` to the HTTP `GET /memory/query` route but not to the
  MCP `recall_query` tool handler (`src/mcp/tools.ts`). Since most clients
  (Claude Code, Claude Desktop) reach the daemon over MCP rather than direct
  HTTP, the telemetry log (`~/.ccrecall/recall-query.log.jsonl`) only captured
  ship smoke-test traffic — actual user calls were silently dropped. Fix:
  `recallQueryHandler` now calls `appendRecallTelemetry` with
  `hitCount = emittedIds.length` (post-budget, matching HTTP semantics) and
  `projectId = null` (the MCP schema does not carry a project parameter).
  Regression coverage added in `tests/mcp.test.ts` using
  `CCRECALL_RECALL_TELEMETRY_PATH` to isolate the test log.

### Notes

- Anyone observing the v0.3.2 7-day hit-rate window should treat the original
  5/28 deadline as void and restart from v0.3.3 ship date (new target: 6/04).
  Samples gathered during the bug window only reflect HTTP-direct traffic and
  cannot be extrapolated to the population — cold-rate estimates from that
  window are not reliable evidence for v0.4.0 batch decisions.

---

## [0.3.2] — 2026-05-21

### Added

- **`recall_query` telemetry for hit-rate analysis.** Every `GET /memory/query`
  call now appends one JSONL row to `~/.ccrecall/recall-query.log.jsonl`:
  truncated query (80 chars), original `queryLen`, `hitCount`, `projectId`,
  `limit`, `maxTokens`. Append failures are swallowed — telemetry must never
  affect endpoint response. Two opt-out knobs:
  `CCRECALL_RECALL_TELEMETRY_OFF=1` disables writes; `CCRECALL_RECALL_TELEMETRY_PATH`
  redirects the log (used by the test suite to keep host telemetry clean).

- **`scripts/recall-hit-rate-report.ts` analysis tool.** Reads the telemetry log
  and cross-references the `memories` table to split zero-hit queries into two
  buckets — *literal mismatch* (keyword appears in some memory body but FTS5
  missed it) vs *truly absent* (keyword nowhere in any memory). Output (markdown
  or `--json`): totals, hit rate, zero-hit breakdown, per-project counts,
  query-length percentiles, and up to 10 samples per category. Designed as the
  L0 quick-fix that feeds the v0.4.0 batch ordering: 1 day of instrumentation +
  7 days of observation → evidence-driven decision between `#28` surfacing UX,
  `#15` tag first-class + Topic CJK, and `#29` scorer epistemic.

### Why

The cold-rate signal (96/116 memories never recalled, 4 batches of major events
that landed in auto memory instead of ccRecall DB) needs an evidence base before
the v0.4.0 batch can pick a direction. This release is pure instrumentation —
no scoring, schema, or recall behaviour changes — so the 7-day observation
period stays clean.

### Notes

- Privacy: query string is truncated to 80 chars before logging. `queryLen`
  preserves the original length so we can still characterise long-query
  distribution. Hashing was considered and rejected because hashing would
  prevent the substring cross-reference that splits literal-mismatch from
  truly-absent.
- Performance: `appendFileSync` runs on the response path; E2E tests assert the
  total round-trip stays under 100ms even with telemetry on.
- This release does NOT flip `CCRECALL_SESSION_START_STRATEGY` default — that
  ships with v0.4.0 once the metric evidence is in.

---

## [0.3.1] — 2026-05-13

### Fixed

- **SessionStart keyword echo chamber.** `hooks/session-start.mjs` used to
  fire `GET /memory/query` with `projectNameFromCwd(cwd)` as the sole FTS5
  keyword, so only memories whose content literally contained the project
  name could surface. Manual atomic-knowledge entries stayed cold while
  prompt-fragment rows quoting the project name were injected every session
  start, inflating `access_count` on noise. A live-DB audit confirmed the
  inverted signal: 4 of 4 post-trust-split manual `recall_save` rows were
  100% cold, while 9 prompt-fragment rows (7.6% of the corpus) produced
  45% of all access events. The fix is an opt-in
  `CCRECALL_SESSION_START_STRATEGY=startup-v1`, which routes the hook
  through a new `GET /memory/startup` endpoint backed by 3-tier selection
  (cold project-scoped → recent-confidence fill → FTS fallback). Default
  remains `legacy` so the v0.3.0 observation period is undisturbed.

- **No token budget on the hook injection path.** `GET /memory/query` and
  the SessionStart hook previously had no token cap, so a single long
  memory row could silently consume thousands of context tokens. Both
  paths now accept an optional `maxTokens` (default 300 on
  `/memory/startup`), apply CJK-aware per-row truncation via the new
  `applyRowBudget` helper, and `memoryService.touch` runs only on
  budget-emitted rows so dropped rows do not poison `access_count`.

### Added

- **`GET /memory/startup?project=&limit=&maxTokens=&q=<fallback>`** —
  SessionStart-tier retrieval. Project param required. Returns
  `{ memories, emittedIds, candidateCount, totalTokenEstimate,
  droppedCount, truncated, project, limit }`.
- **`Database.getStartupMemories(projectId, limit, fallbackKeyword?)`** —
  3-tier selection helper, public for callers that want the selection
  logic without HTTP overhead.
- **`applyRowBudget(rows, maxTokens, perRowCharCap)`** in
  `src/core/token-budget.ts` — generic CJK-aware row budget helper.
  Reused by `/memory/query` and `/memory/startup`.
- **`CCRECALL_SESSION_START_STRATEGY` env var** — `legacy` (default) |
  `startup-v1` | `off`. Controls which retrieval path the SessionStart
  hook uses.
- **Opt-in JSONL telemetry** at `~/.ccrecall/startup-recall.log.jsonl`
  while `startup-v1` is active (disable with `CCRECALL_TELEMETRY=off`).
  Records `{ ts, projectId, emittedIds, droppedCount }` per session
  start — enough for a 7-day dogfood gate to measure whether
  atomic-knowledge surfacing actually improved.

### Migration

No schema migration. Existing `~/.claude/settings.json` hooks continue
to work unchanged; the new strategy is opt-in via env var only.

---

## [0.3.0] — 2026-05-06

### ⚠️ Breaking — harvest write path

Hook auto-harvester (`POST /session/end`) now writes to a new
`session_journal` table instead of `memories`. Manual `recall_save` is
unchanged — it still writes directly to `memories`. This is the
architectural fix for issue #21 (and the underlying root cause of
issue #25's 0/39 hit rate): the rule scorer was on the persistence
gate, not on a trust grade. Adding more regex patterns would have only
delayed the next failure mode. Splitting low-trust harvest from
high-trust memories lets the harvester record candidates broadly while
recall results stay clean.

`recall_query` / `recall_context` / `recall_query` results are not
affected by journal entries — by design they only read `memories`.

**Response field rename**: `POST /session/end` returns `journalSaved`
(was `memoriesSaved`). Hooks ignore the response body, so installed
hooks continue to work without reinstall.

### Added

- **Schema v22**: `session_journal` table with `(session_id, message_id,
  content, content_hash, score, reasons_json, status, expires_at,
  promoted_memory_id, project_id, created_at)`. `idx_journal_status`
  and `idx_journal_hash UNIQUE` for sweep + idempotency.
- **`ccmem promote <id>`** — manual promotion to memories. Atomic:
  saveMemory → saveMemoryTopics → rebuildKnowledgeMap →
  promoteJournalEntry. Optional `--type` (default `discovery`) and
  `--confidence` (default `0.7`) flags. Returns 409 if already
  promoted, 404 if not found.
- **`ccmem reject <id>`** — soft-delete with 7-day TTL via `expires_at`.
  Decay sweep cleans up after expiry.
- **`/health` endpoint** gains `journalPendingCount`. Surfacing the
  pending queue is how users discover candidates worth promoting —
  manual-only on purpose; auto-promote would re-introduce the failure
  mode we just removed.
- **Decay sweep** in the existing `MaintenanceCoordinator` tick:
  rejected past `expires_at` and pending older than 30 days are
  deleted. Promoted entries kept as audit trail. Memories table never
  touched (manual saves exempt by table boundary).

### Changed

- `summarizer.ts` removed the `score >= KNOWLEDGE_THRESHOLD` (≥ 2)
  persistence gate. Hard floor preserved: `noise` / `process-report`
  reasons still short-circuit (these are not knowledge regardless of
  where they land).
- `buildMemoryFromSession` renamed to `buildJournalCandidate`, returns
  `JournalEntryInput` with re-scored `score` + `reasonsJson` metadata.
  Score is recomputed at journal-write time (cheap regex on <2KB text)
  so we don't need a v23 migration for `harvest_score` columns.

### Migration

- v22 migration runs automatically on daemon startup. Pre-check throws
  if `memories` table is missing (would dangle FK), recommending
  restore from pre-v22 backup.
- **Backup recommended before upgrading**:
  `cp ~/.ccrecall/ccrecall.db ~/.ccrecall/ccrecall.db.pre-v22.bak`
- Existing memories rows stay queryable as before. The 17 historical
  `type='query'` rows from v0.2.x harvest are not migrated to journal —
  they're frozen in place; new harvest writes go to journal from now.

### Tests

- +22 tests across 5 commits (schema target / journal DAO / trust
  boundary / promote+reject endpoints / sweep TTL / health field)
- 535 → 557 tests passing.

### First-run observation period

Plan-critic acceptance criteria:

| Day | Indicator | Threshold | Failure reading |
|-----|-----------|-----------|-----------------|
| 14  | journal write count | ≥ 50 | gate-removal didn't unblock — issue is upstream of `pickLastSubstantialAssistant` |
| 30  | manual promote count | ≥ 3  | surfacing is insufficient — escalate to issue #21 P2 (promotion UX) |

Tracking: [issue #21](https://github.com/tznthou/ccRecall/issues/21).

### Upgrade checklist

- `pnpm install -g @tznthou/ccrecall@0.3.0` (or your usual install path).
- Optional: backup DB before restart (see Migration section).
- `launchctl kickstart -k gui/$UID/com.tznthou.ccrecall` to restart the
  daemon. v22 migration runs on first connection.
- `curl http://127.0.0.1:7749/health` — verify `version: "0.3.0"` and
  the new `journalPendingCount` field.

---

## [0.2.7] — 2026-05-06

### Fixed

- **`extractOutcome` skips session wrap-up reports** (PR #24). Dogfood corpus audit (39 v=2 committed/tested sessions) found 100% sub-threshold scoring because `pickLastSubstantialAssistant` captured session-completion summary reports (process meta) instead of real implementation outcomes. The walk-back loop now skips process-report candidates and falls back to earlier substantial assistant text. `scoreKnowledgeBearing` also short-circuits process-report → score 0 (defense in depth).

### Added

- `isProcessReport(text)` exported from `src/core/outcome-scorer.ts` and consumed by `outcome-extractor.ts`. `PROCESS_REPORT_RES` is anchored at `^` so long mid-text mentions do not misfire. Patterns cover CJK and English session-completion markers, slash-command form, and colon-separated headings, with optional markdown heading prefix and emoji (`💾🟢✅`).
- `PROCESS_REPORT_MAX_LEN = 5000` length gate in `isProcessReport` to prevent regex linear-scan on megabyte-scale assistant text (security: ReDoS prevention).

### ⚠️ Known limitation — prerequisite fix, not sufficient

This fix unblocks the harvester's view of real outcomes (wrap-up reports no longer hide them) but **does not on its own raise the hit rate above zero**. The audit shows real implementation outcomes now reach the scorer, but they stay sub-threshold due to category coverage gaps in the 5-category rule scorer:

- Chinese commit confirmation (`Commit 6de0666 落地`) — score 0
- `## 修復總結 / 完工總結` tables — score 1 (occasionally hits decision-language)
- Phase milestones (`## Phase 1 完成 ✅ | Step | Commit |`) — score 0

Tracking: [issue #25](https://github.com/tznthou/ccRecall/issues/25). Same protocol as #23 — extend anchors deliberately when 3+ corroborating reports converge on a category gap.

### Tests

- +11 new unit tests (8 process-report scorer cases + 2 extractor fallback cases + 1 oversized input length-gate test).
- Test count: 524 → 535.

### Quality pipeline

- ✅ Codex Review: 1 Medium (slash/colon regex gap) + 1 Low (`流程` alternation too broad) → both fixed.
- ⏭️ Simplify: 4 candidates considered, all ruled out (no genuine simplification).
- ✅ Security: 1 Medium (ReDoS length gate) fixed; 3 Low declined per gogo override.
- ✅ Final Verify: build / typecheck / lint / 535 tests all green.

### Upgrade checklist

- `pnpm install -g @tznthou/ccrecall@0.2.7` (or your usual install path).
- `launchctl kickstart -k gui/$UID/com.tznthou.ccrecall` to restart the daemon.
- `curl http://127.0.0.1:7749/health` to verify `version: "0.2.7"`.
- No schema migration in this release. No DB backup needed.

---

## [0.2.6] — 2026-04-30

### Changed

- **Harvester source-of-truth switched from "first user prompt" to "outcome cluster"** (closes #18). The pre-0.2.6 harvester captured the first user prompt and labeled it `type='query'` — a live audit (n=104) showed 94% noise and **zero genuine knowledge entries from the auto-harvester**; all 4 high-quality entries came from manual `recall_save`. The new pipeline picks the last substantial assistant message from a session and gates harvest on a 5-category rule-based scorer (decision-language / impl-facts / constraints / cause-effect / validation), threshold ≥ 2.

### Added

- `src/core/outcome-extractor.ts` — picks the last substantial assistant text. `isSubstantial()` has three branches: length ≥ 200 chars, markdown structure (header / fenced code / bullet / checkbox), or scorer threshold reached.
- `src/core/outcome-scorer.ts` — 5-category regex scorer with internal noise short-circuit (drops bare ack tokens like `done` / `完成` / `ok` before they accumulate weak signals).
- Schema migration **v21**: adds `harvest_text TEXT` column to the `sessions` table. Idempotent ALTER TABLE, forward-only — existing sessions keep `harvest_text = NULL` by design.
- `MAX_HARVEST_LEN = 2000` truncation cap on harvested text before persistence (aligned with the read-side `<300 tokens per memory` injection budget).

### ⚠️ Known limitation — English coverage

The scorer's pattern set was corpus-validated against **Mandarin Chinese sessions only** (the maintainer's own dogfooded ccRecall DB):

- Group A: 91 noise sub-threshold (90/91 = 98.9%)
- Group B: 50 outcome sessions (49/50 sub-threshold = 98%)

Each of the 5 categories ships with 1–3 anchor patterns per language as plan-time scaffolding. **English-language sessions are likely to clear the threshold less often than the plan-target 60–80% skip rate suggests** — the harvester will write fewer new memories than expected for English-only adopters until pattern coverage expands.

Tracking: [issue #23](https://github.com/tznthou/ccRecall/issues/23). Contribute a redacted excerpt of an English session that should have harvested but didn't, and we'll extend anchors deliberately when 3+ corroborating reports converge on a category gap.

### Migration notes

- Migration v21 is **forward-only**. Sessions indexed before v0.2.6 keep `harvest_text = NULL` and stay outside the new harvest pipeline. The indexer fires only when `mtime` changes (`indexer.ts:95`), and the SUMMARY_VERSION bump 1→2 deliberately does not trigger a full reindex of historical sessions.
- Existing memories from pre-v0.2.6 versions are **preserved**. A separate cleanup release will purge `[intent]`-prefixed legacy noise (matching `access_count = 0 AND type = 'query' AND content LIKE '[intent]%'`) with a backup table and 7-day observation window.
- Strict no-fallback contract in `buildMemoryFromSession`: when `harvestText` is `NULL`, `intentText` / `summaryText` / `outcomeStatus` are all ignored. Returns `null` so `/session/end` reports `reason: 'session has no summary'`.

### Tests

- 34 new unit tests covering extractor (10) + scorer (20) + 4 in `tests/session-end.test.ts` for the no-fallback contract.
- Test count: 528 → 524 (–4 net; +34 new, –6 dead `collectToolEvidence` evidence tests deleted during simplify, plus other consolidations).
- No assertion softening — `session-end.test.ts` fixture rewrites are documented as needs change driven by issue #18 (outcome cluster replaces intent+summary), not silent test softening.

### Quality pipeline

- **Codex review** (1 of 2 fixed): M1 `isSubstantial()` scorer fallback added so short plain-text outcomes (< 200 chars, no markdown) like `Root cause: x.ts:42. 495/495 tests pass.` are not silently dropped before scoring. M2 (folding `hasCommitInvoked`/`filesTouched` into `harvestText`) declined — minimal `{lastAssistantText}` payload was a deliberate plan-critic round-2 design to avoid structural noise polluting FTS5 ranking.
- **Simplify** (4 of 7 applied): drop unused `collectToolEvidence` + evidence tests (verified zero downstream consumers via grep); align structural regex to the project's `ReadonlyArray<RegExp>` idiom; align `IMPL_FACTS` extension list and add trailing `\b`; trim stale comment that referenced no-longer-existing `isHarvestNoise` overlap. 3 declined: `harvester-filter.ts` orphaning is out-of-scope, remaining JSON.parse consolidation is pre-existing.
- **Security review** (Critical:0 High:0 Medium:2 Low:2): both Mediums solved at one change point — A10 unbounded `harvest_text` write to DB and A09 dry-run `candidate.content` exposure — by the `MAX_HARVEST_LEN = 2000` cap. Two Lows reported but not fixed per gogo policy.
- **Final verify**: build / typecheck / lint / 524 tests all green.

### Upgrade checklist

```bash
# 1. Back up the DB before migration v21 (recommended — Code Protection Protocol)
cp ~/.ccrecall/ccrecall.db ~/.ccrecall/ccrecall.db.pre-issue18.$(date +%Y%m%d).bak

# 2. Install 0.2.6
npm i -g @tznthou/ccrecall@0.2.6

# 3. Restart daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 4. Verify version + integrity
curl -s http://127.0.0.1:7749/health | jq .
# Expect: version="0.2.6", lastIntegrityCheckOk=true
# (sessions table now has harvest_text column; existing rows are NULL by design)

# 5. After 7 days of clean operation, remove the backup
rm ~/.ccrecall/ccrecall.db.pre-issue18.*.bak
```

Closes [#18](https://github.com/tznthou/ccRecall/issues/18). Tracking limitation: [#23](https://github.com/tznthou/ccRecall/issues/23).

---

## [0.2.5] — 2026-04-29

### Fixed

- **WAL file growth on long-uptime daemons** (issue #11). `runIndexer` now ends with `PRAGMA wal_checkpoint(TRUNCATE)`, the only checkpoint mode that actually resets the WAL file to 0 bytes on disk. Previously the WAL drifted up to ~1:1 with the main DB between SQLite's passive auto-checkpoints — observed at 624 MB after 8 hours of uptime (issue #11 evidence). PASSIVE/FULL modes were ruled out: they mark frames for reuse but never shrink the on-disk file, so disk-watching operators would still see the growth.

### Motivation

When ccRecall ran 22.9 hours uptime against a real workload, the WAL sidecar reached 6.8 MB — small in absolute terms but unbounded in principle, and the original 8.4-hour / 624 MB observation in issue #11 proved the upper bound was effectively the main DB size. We considered three approaches and picked one:

| Option | Disk shrink | Blocks readers | Verdict |
|--------|-------------|---------------|---------|
| Tune `wal_autocheckpoint` smaller | No (passive) | No | Doesn't solve disk visibility |
| Background timer | Yes | Brief stall | Adds timer lifecycle + race surface |
| **End-of-batch TRUNCATE** | **Yes** | **Brief, safe at batch end** | Chosen |

Indexer batch end has no concurrent indexer write and HTTP query reads are millisecond-scale, so the brief reader stall is acceptable. If a long-running reader holds a snapshot past `busy_timeout`, SQLite returns `busy=1` and the next batch retries — `console.warn` surfaces this so operators know.

### Why not SIGTERM-only checkpoint

The original quick-fix sketch was "add `wal_checkpoint(TRUNCATE)` to the SIGTERM handler." A standalone reproduction confirmed `db.close()` already triggers SQLite's last-connection truncate (200-session WAL: 4.1 MB → 0 bytes on close), so a SIGTERM hook would have been redundant and would not have addressed the *during-uptime* growth that issue #11 actually documents.

### Tests

- 3 new test cases in `tests/wal-checkpoint.test.ts` covering the method itself (200-session write → TRUNCATE → 0 bytes), idempotency on a clean WAL, and end-to-end indexer integration (50-session batch → WAL = 0 after `runIndexer`).
- Test count: 492 → 495.

### Quality pipeline

- Codex review (1 Medium fixed): `busy=1` was silently swallowed; now logs `[indexer] WAL checkpoint busy — readers held snapshot; deferred to next batch`.
- Simplifier (2 fixes): unreachable nullish fallback dropped (`PRAGMA wal_checkpoint` contract guarantees one row); redundant comment block tightened.
- Security review: C:0 H:0 M:0 L:2 — both Low (log-message diagnostic precision); not fixed per gogo policy.
- Final verify: build / typecheck / lint / 495 tests all green.

### Upgrade checklist

```bash
# 1. Install 0.2.5
npm i -g @tznthou/ccrecall@0.2.5

# 2. Restart daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. Verify
curl -s http://127.0.0.1:7749/health | jq .version
# Expect: "0.2.5"

# 4. Inspect WAL after the next indexer batch fires
ls -lah ~/.ccrecall/ccrecall.db-wal
# Expect: typically 0 bytes (or near-0 if a reader was active during checkpoint)
```

Closes [#11](https://github.com/tznthou/ccRecall/issues/11).

---

## [0.2.4] — 2026-04-28

### Added

- **English progress / control noise patterns** in `isProgressShell()`. The 0.2.3 noise filter caught language-neutral slash commands but only CJK progress shells and CJK speculative reflection — English-language adopters would re-introduce ~25-30% of the noise the CJK filter had just removed. The new `ENGLISH_PROGRESS_RES` list covers `status?` / `any progress?` / `what's next` / `where are we` / `are we done yet?` / `continue` / `keep going` / `proceed` / `done?` / `all good?` and the case-insensitive variants. All entries are `^...$`-anchored so concrete inquiries carrying topic detail (e.g. `what's next on the roadmap`, `continue with the auth refactor`) are still kept. Closes #17.

### Motivation

0.2.3 was shipped on a CJK-only audit corpus (n=89). The filter design was tested against the live data we had, but the filter itself encoded a dataset bias: progress and reflection patterns were CJK-specific, leaving English-language usage entirely unfiltered. Slash commands were already language-neutral, but `status?` / `continue` / `where are we` are exactly the same kind of conversation-control shell — short, recurring, zero knowledge value.

### Out of scope

- **English reflection patterns deliberately not added.** `did we just X` and `didn't we just Y` are too ambiguous between pure speculation (correct to filter) and concrete inquiry like `did we just commit the migration?` (wrong to filter). Same trap that forced dropping `^我們剛剛` in 0.2.3 — there's no high-signal English subset to anchor on, so the safer behavior is to keep all English reflections.
- Other CJK languages (Japanese 進捗, Korean 진행) — wait for real adopters before extending vocab.

### Tests

- 5 new test cases in `tests/harvester-filter.test.ts` covering the English shell flag-positives, case-insensitivity, false-positive guards (concrete topic suffixes), and the deliberate non-coverage of English reflection.
- Test count: 487 → 492.

### Upgrade checklist

```bash
# 1. Install 0.2.4
npm i -g @tznthou/ccrecall@0.2.4

# 2. Restart daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. Verify
curl -s http://127.0.0.1:7749/health | jq .version
# Expect: "0.2.4"
```

---

## [0.2.3] — 2026-04-28

### Added

- **Harvest noise filter** (`isHarvestNoise()` in `src/core/harvester-filter.ts`). Hook auto-harvest now skips conversation-control noise before writing to the memories table: bare slash commands (`/clear`, `/model`, `/compact`), pure-CJK progress query shells (`繼續我們的進度`, `確認我們現在的進度`, `這個專案進度如何?`), and speculative self-reflection openings (`我們剛是不是 …`). False-positive guards: short-text 30-char cap on slash and progress detection so audit queries carrying concrete technical detail still pass; reflection narrowed to the high-signal `^我們剛是不是` prefix so concrete inquiries like `我們剛剛 github 沒有發 tag ？` are kept.
- **`'query'` MemoryType** added to the union, MCP `MEMORY_TYPES` enum, and HTTP `VALID_MEMORY_TYPES` set. Hook-harvested memories now always carry `type='query'` regardless of session outcome — the prompt itself is a query, not a decision or discovery, even when the underlying session ended in a commit. `decision` / `discovery` / `feedback` / `preference` / `pattern` are reserved for explicit `recall_save` writes.

### Changed

- **`buildMemoryFromSession()` no longer uses outcome to infer memory type**. Outcome (`committed` / `tested` / `null`) still drives `confidence` (0.9 / 0.8 / 0.7 — the certainty signal is genuine), but conflating outcome with knowledge category was forcing every committed work session into `decision` even when the prompt was just a progress query.

### Removed

- `inferMemoryType()` (sole caller deleted, no public API).

### Motivation

A live-DB audit showed 84% of hook-harvested memories were never recalled. Tracing the bottom-quartile entries surfaced the actual cost: bare `/clear` / `/model` invocations, repeated 「確認進度」 shells, and conversational reflection were all being written as if they were `discovery`- or `decision`-grade memories. The topic system (1,767 memory↔topic links across 89 memories — average 19.9 topics each) was further inflating top-topic hit rates above 80% because the noise wrote to the same generic English `topic_keys` (`docs`, `bug-fix`, `testing`) the rest of the corpus shared. A dry-run of the new filter against the live 89 entries flagged 23 (25.8%) as noise — almost exactly the bottom-quartile recall cohort. Reclassifying the rest as `query` separates "user asked X at time T" from "we learned Y" so a future filter pass on `recall_query` can opt out of returning queries-as-memories. No backfill of existing entries — historical records keep their original type to preserve audit history.

### Tests

- 12 new cases in `tests/harvester-filter.test.ts` (slash / progress / reflection / fallback / false-positive guards) + 2 integration cases in `tests/session-end.test.ts` covering noise skip and audit-query preservation.
- Test count: 475 → 487.

### Upgrade checklist

```bash
# 1. Install 0.2.3
npm i -g @tznthou/ccrecall@0.2.3

# 2. Restart daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. Verify
curl -s http://127.0.0.1:7749/health | jq .version
# Expect: "0.2.3"
```

---

## [0.2.2] — 2026-04-27

### Fixed

- **CJK case 5: LIKE fallback now uses AND across short tokens**. The short-token fallback (any whitespace-split token under 3 characters, gating the LIKE path because the trigram tokenizer cannot index <3-char tokens) was wrapping the entire raw query in `%...%`. That collapsed AND semantics into substring match: `queryMemories('UI 記憶')` only hit documents where `UI` was immediately followed by ` 記憶` as a contiguous substring. Mixed Latin + CJK queries (the most common shape — `UI 記憶`, `DB 查詢`, `API 路由`, `CI 流程`) silently dropped any document where the tokens were separated. The fallback now splits on whitespace and ANDs each token's LIKE clause; `searchSessionsFallback` keeps the per-column OR within each token. Pure single-token short queries (bare `記憶`, `UI`) reduce to the prior single-LIKE behavior with no observable change.

### Security

- **Cap LIKE fallback token count at 20** to bound SQL prepare cost. Without the cap, a caller could pass `'a b c d e ...'` with 10 000 tokens and either stall the synchronous `prepare()` pass or hit `SQLITE_MAX_VARIABLE_NUMBER` (each token contributes 1 bind param in `queryMemoriesFallback`, 5 in `searchSessionsFallback`). 20 covers any realistic search query. Maps to OWASP A10 (mishandling exceptional conditions, unbounded resource consumption) and AI-vuln #5 (missing input validation).

### Motivation

All five deferred CJK edge cases tracked in #13 were reproduced locally. Case 5 was the highest-impact false-negative for end users — recall returned 0 hits with no signal that anything was wrong — and the only one fixable without an ingest re-index. Cases 1 / 2 / 4 (full-width punctuation, NFC↔NFD divergence, halfwidth ↔ fullwidth katakana) need NFKC normalization at both ingest and query boundaries and stay deferred until the storage governance work converges. Case 3 (snippet boundary under the trigram tokenizer) is UX-only and stays deferred.

### Tests

- 9 new tests across `tests/memories.test.ts` (7) and `tests/database.test.ts` (2): single-token unchanged behavior, mixed Latin+CJK AND, token order independence, whitespace normalization, wildcard escape, and the DoS token-cap guard.
- Test count: 463 → 472.

### Upgrade checklist

```bash
# 1. Install 0.2.2
npm i -g @tznthou/ccrecall@0.2.2

# 2. Restart daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. Verify
curl -s http://127.0.0.1:7749/health | jq .version
# Expect: "0.2.2"
```

---

## [0.2.1] — 2026-04-25

### Added

- **Runtime `PRAGMA integrity_check` monitor** — periodic SQLite health probe that runs once on daemon startup and every six hours thereafter. Surfaces index, FTS, and B-tree drift that silent write-path bugs would otherwise leave dormant until the next manual REINDEX. Read-only pragma, safe against the live WAL database with no reader/writer contention. The `setInterval` timer is `unref`'d so the monitor never holds the event loop alive; `coordinator.stop()` is the clean shutdown path.
- **`/health` now reports `lastIntegrityCheckAt` and `lastIntegrityCheckOk`** — gives liveness probes the most recent tick's ISO timestamp and pass/fail boolean. The full drift output (multi-line `PRAGMA integrity_check` result) is written to `~/.ccrecall/integrity-alerts/integrity-check-<timestamp>.log` rather than kept in the cache — `/health` stays a lightweight liveness signal, not a forensic store.
- **Single-flight scheduling** — if the 6-hour interval fires while a prior tick is still running, the new call is dropped instead of racing the in-flight pragma.

### Motivation

On 2026-04-24 an ad-hoc `PRAGMA integrity_check` surfaced a silent index drift (row 48 missing from `idx_memories_access`) that had survived a full `VACUUM`; only a manual `REINDEX` caught it. This release is the detection layer — it does not prevent drift from happening, but it caps silent-drift duration at six hours. When drift is detected, the alert log explicitly instructs snapshotting the DB (`cp ~/.ccrecall/ccrecall.db ~/ccrecall-drift-snapshot.db`) **before** running any repair, so the forensic state is preserved for analysis.

### Docs

- Architecture / CLAUDE.md notes now document the integrity monitor's place in the governance surface (detection layer; Tier 0/1 root-cause work still ahead).
- Memory types documentation clarified to distinguish liveness data (`/health` cache) from forensic records (alert files on disk).

### Tests

- `tests/integrity-monitor.test.ts` (145 lines) covers start/stop lifecycle, single-flight guard, timer cadence with injected clock, `/health` surface, alert file layout, and the read-only guarantee against a live WAL database.
- Test count: 451 → 463.

### Upgrade checklist

```bash
# 1. Install 0.2.1
npm i -g @tznthou/ccrecall@0.2.1

# 2. Restart daemon so it picks up the new build
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. Verify the monitor is live
curl -s http://127.0.0.1:7749/health | jq '{lastIntegrityCheckAt, lastIntegrityCheckOk}'
# Expect: recent ISO timestamp + "lastIntegrityCheckOk": true
```

If `lastIntegrityCheckOk` ever reports `false`, inspect `~/.ccrecall/integrity-alerts/` for the full forensic output before running any repair.

---

## [0.2.0] — 2026-04-21

### Breaking

- **Dropped the four legacy message tables** — `messages`, `message_content`, `message_archive`, and `messages_fts` (plus their FTS5 triggers and indexes) are removed. These were inherited when ccRecall forked core modules from ccRewind; an internal audit confirmed zero functional loss from dropping them. Memory recall, session summaries, FTS on memories and sessions, and harvest all continue to work unchanged — all of those paths query `memories_fts` / `sessions_fts` / `sessions.summary_text`, never the messages tables.
- **Removed public `Database` methods**: `getMessages`, `getMessageContext`, `search`, `getSessionTokenStats`, plus the associated types `Message`, `MessageContext`, `SearchPage`, `SearchResult`, `SearchScope`, `SessionTokenStats`. None had a production caller (verified via grep of the entire repo + all hooks / MCP tools / HTTP routes); they were dead code kept alive only by tests that exercised their own removal.
- **Schema bumped to v20.**

### User impact

**Zero functional impact** — recall behaves identically. What changes is the on-disk DB: a healthy ccRecall install that accumulated ~700 MB over two weeks under the old schema will collapse to single-digit MB once the user reclaims space with `sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'`. Projected year-over-year storage drops from ~95 GB/year to a few GB over a decade.

### Migration

- **Automatic on daemon start.** v19 → v20 runs in a single SQLite transaction:
  1. Pre-flight `copyFileSync(dbPath, dbPath + '.pre-v20.bak')` — captures a snapshot so non-SQL failures (disk full, segfault, corrupted WAL) can't orphan data. SQL-level errors are already covered by transaction auto-rollback.
  2. Creates `message_uuids (uuid PK, session_id REFERENCES sessions ON DELETE CASCADE)` + `idx_message_uuids_session`.
  3. Backfills from `messages`, ordered by session age (older sessions own a shared uuid on replay — matches the pre-existing dedup semantics).
  4. Verifies `COUNT(DISTINCT uuid) FROM messages` equals `COUNT(*) FROM message_uuids`. Mismatch throws with a clear message; transaction rolls back, DB stays at v19, backup file is on disk.
  5. Drops the four tables + their triggers in dependency order.
- **Auto-`VACUUM` after migration removed.** On mature ~700 MB DBs it froze daemon startup for multiple minutes. VACUUM is now user-driven: `sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'` (stop the daemon first — `ccmem uninstall-daemon` or `launchctl stop com.tznthou.ccrecall`).
- **`PRAGMA busy_timeout = 5000`** added to the Database constructor so concurrent reads (e.g. a stray `sqlite3` CLI) don't crash the daemon with SQLITE_BUSY.

### Added

- **`ccmem cleanup --orphans`** CLI — lists memories whose `session_id` points at a session row that no longer exists (test fixtures, manual `DELETE FROM sessions`, partial-index race). Default is a **read-only dry run** — pure SELECT, safe alongside a live daemon. `--yes` deletes after stdin confirmation in a single transaction. `--reconcile` opt-in runs a full indexer pass first (useful when the DB is known-stale); this is a write path, so stop the daemon first to avoid SQLite writer contention. Manual memories (`session_id IS NULL`) are left alone.
- **`message_uuids` lookup table** — the only piece that survives from the messages infrastructure. `indexSession()` writes `{uuid, session_id}` here; `getExistingUuids()` reads from here for resumed-session replay dedup. Tiny table: one row per message with a uuid, no content, session_id FK cascades on delete.

### Removed

- Search-related private helpers that had no remaining callers after `search()` went: `fts5QuoteIfNeeded`, `likePattern`, `hasShortToken`, `VALID_OUTCOMES`, `parseOutcomeStatus` — **kept**, because `searchSessions()` reuses them.
- `deleteSubagentSession()` stopped issuing `DELETE FROM messages` explicitly — FK cascade from `sessions` now handles `message_uuids` and `session_files`.

### Tests

- Deleted `tests/fts5-cjk.test.ts` (targeted `db.search()`, which no longer exists).
- Deleted `tests/migration-v19.test.ts` — its assertions test schema state that v20 immediately discards. Coverage folded into the new `tests/migration-v20.test.ts`, which runs:
  - Fresh-DB state (v20 tables present, 4 legacy tables absent, `schema_version` row = 20, FK CASCADE from sessions → message_uuids).
  - v19 → v20 upgrade happy path (rewinds a fresh DB to simulate v19, seeds messages, reopens, verifies backup file + backfilled `message_uuids` + dropped tables).
  - Ordered-backfill semantics (older session owns a shared uuid).
  - Negative-path abort (backfill count mismatch throws, transaction rolls back, backup intact).
- Rewrote `indexSession` / `archiveStaleSessionsExcept` asserts in `tests/database.test.ts` / `tests/indexer.test.ts` to check `message_uuids` + `session.messageCount` instead of message content.
- Test count: 477 → 451 (removed 31 asserts for removed code; added 11 new tests for v20 migration + cleanup CLI).

### Upgrade checklist

```bash
# 1. Stop the daemon
ccmem uninstall-daemon   # or launchctl stop com.tznthou.ccrecall

# 2. Install 0.2.0
npm i -g @tznthou/ccrecall@0.2.0

# 3. Start — migration runs on first boot, backup lands next to the DB
ccmem install-daemon
tail -f ~/.ccrecall/daemon.log   # watch for "Pre-v20 backup created at ..."

# 4. Reclaim disk (optional but recommended)
launchctl stop com.tznthou.ccrecall
sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'
launchctl start com.tznthou.ccrecall

# 5. Once happy, remove the backup
rm ~/.ccrecall/ccrecall.db.pre-v20.bak
```

---

## [0.1.7] — 2026-04-20

### Added

- **Token budget on `recall_query` / `recall_context`** ([#12](https://github.com/tznthou/ccRecall/issues/12)) — public docs advertised `<300 tokens` per recall call but the code returned the full `m.content` of every match with no cap. A single long-form memory could silently inflate a recall call to 1500+ tokens.
  - New `src/core/token-budget.ts` — CJK-aware token estimator (~1 token per CJK char, ~0.3 per Latin char) + code-point-safe `truncateToChars`.
  - Per-row char cap (default 150 chars, ellipsis suffix) so a single long memory can't monopolize output.
  - Total-output budget (default 300 tokens) with visible trailer `(... +N more memories truncated)` — truncation is never silent.
  - Optional `maxTokens` field on both MCP tool schemas (positive, ≤ 2000); defaults honor the documented contract, callers with budget headroom can opt in.
  - `docs/tutorial.md` + `docs/tutorial_zh.md` updated to describe the target as `~300 tokens by default (configurable via maxTokens)` rather than a hard cap.

### Fixed

- **`touch()` bumped `access_count` on budget-dropped memories** — after token-budget truncation, `recall_query` / `recall_context` used to mark every DB row returned by the query as "surfaced", even rows that didn't make it into the final output. That skewed the decay / compression pipeline toward memories the caller never actually saw. `formatMemories` and `formatContextResult` now return `{ text, emittedIds }` and handlers touch only `emittedIds`. Caught by adversarial Codex review during the release pipeline.
- **Token budget leaked past `maxTokens`** — the initial budget accountant only counted memory rows. Trailers, blank lines, and the dynamic markdown headers in `formatContextResult` (`# Relevant memories`, `## Topic: …`, `## FTS fallback`) were not counted, so a realistic call could still cross the advertised cap. Replaced the fixed `HEADER_OVERHEAD_TOKENS = 60` estimate with per-header `approximateTokens()` and reserved `TRAILER_RESERVE_TOKENS = 20` upfront.

### Notes

- Issue #12 kept the `maxTokens` override as a soft target rather than a hard server-side cap. A Codex finding argued the MCP schema field lets model-controlled callers bypass the ceiling; the project's documented design trades that for explicit opt-in flexibility (the schema description spells out the default honors `<300`). A hard cap is a separate design call, not a bug fix.
- Total: 22 new tests (18 `token-budget.test.ts` + 4 MCP integration cases), 477 passing overall.

---

## [0.1.6] — 2026-04-19

### Fixed

- **FTS5 search returned 0 results for CJK queries** ([#10](https://github.com/tznthou/ccRecall/issues/10)) — the `unicode61` tokenizer splits Han/Hiragana/Katakana/Hangul on every character, which means queries shorter than the FTS5 minimum match length (typically 3) found nothing. Users hitting `recall_query` with Chinese/Japanese/Korean terms got silent zero-row responses.
  - Replaced `unicode61` with `trigram` tokenizer across all three FTS5 tables (`memories_fts`, `sessions_fts`, `messages_fts`).
  - Added LIKE fallback for any query containing a token shorter than 3 characters — this also fixes 2-char Latin acronyms (`UI`, `DB`, `CI`, `PR`) that had the same problem.
  - Migration **v19** rebuilds all three FTS tables in a single transaction (`DROP + CREATE + INSERT SELECT`). Benchmark: ~1 second on a 587 MB / 109K-message DB (30× faster than the 30 s budget the plan allowed for).

### Changed

- **`queryMemories` ORDER BY swap** — `EFFECTIVE_CONFIDENCE DESC` is now the primary sort, with `rank` as tiebreaker. The trigram tokenizer makes BM25 scoring unstable on short content; decay semantics (memories have lifetimes) are the intended ordering anyway.

### Internal

- Codex adversarial review caught a blind spot in the original plan: the fallback gate was written for CJK only, but trigram misses any token < 3 chars regardless of script. Widened `containsCJK()` → `hasShortToken()` and dropped the unused CJK utility.
- 455 tests (433 baseline + 22 new: 15 FTS5 CJK regression + 7 migration v19 schema/backfill).

---

## [0.1.5] — 2026-04-18

### Changed

- **MCP tool descriptions now defer to Claude Code's auto memory** ([#9](https://github.com/tznthou/ccRecall/issues/9)) — before this release, every tool's description said some variant of "use when user references past work", which overlapped exactly with auto memory's scope. Claude ended up defaulting to whichever system had concrete instructions (auto memory via CLAUDE.md), leaving `recall_query` / `recall_save` idle.
  - `recall_query`: "USE ONLY AFTER checking auto memory first"
  - `recall_context`: same deference + explicit topic-vs-FTS guidance
  - `recall_save`: "RARELY USED MANUALLY — SessionEnd hook auto-harvests each session"
  - README (both versions) gained a `## ccRecall vs auto memory` section with a division-of-labor table.

### Security

- **`install-hooks` tmp file now created with mode 0o600 [M01]** — `writeFileSync` was relying on the default `0o666 & ~umask`, leaving the tmp `settings.json` briefly world-readable between write and atomic rename. Caught by the release-pipeline security pass.

### Docs

- `docs/research/ai-long-term-memory-design.md` — private tool references (internal skills / handover docs) rewritten into functional descriptions. Publicly installable tools (`Serena MCP` etc.) kept named.

---

## [0.1.4] — 2026-04-18

### Fixed

- **`ccmem --version` / `-v` / `version`** ([#7](https://github.com/tznthou/ccRecall/issues/7)) — previously fell through to `startDaemon()`, which crashed with `EADDRINUSE` when a LaunchAgent was already running, or hung on indexing on a fresh machine. Now prints the version and exits.
- **`install-hooks` backup filename format** ([#8](https://github.com/tznthou/ccRecall/issues/8)) — changed from epoch milliseconds (`settings.json.bak-1776509587711`) to ISO-8601-ish (`settings.json.bak-2026-04-18T18-50-00-123`) — sortable, Windows-safe, millisecond-precise.
  - First cut of this fix dropped sub-second precision. Automated Codex review caught it: two `install-hooks` runs in the same second would overwrite the same backup, silently destroying the only copy of the user's original `settings.json`. Fixed in the same release, regression test locks the format.

### Docs

- `docs/research/` now public — three research notes (`ccrecall-for-kids`, `ai-long-term-memory-design`, `ccrewind-memory-service-architecture`) moved out of private `.claude/`. The tutorial's "Going Deeper" links finally resolve on GitHub.
- New `docs/launchd_zh.md` mirrors the English LaunchAgent guide.
- README ccRewind URL typo fixed (`github.com/user` → `github.com/tznthou`).

---

## [0.1.3] — 2026-04-18

### Fixed

- **`package.json` engines syntax** ([#1](https://github.com/tznthou/ccRecall/issues/1)) — was comma-separated; npm emitted EBADENGINE on every install. Now whitespace-separated per spec.
- **`/health` reports the actual package version** ([#2](https://github.com/tznthou/ccRecall/issues/2)) — previously hardcoded to `0.1.0`.
- **`/health` reports the active SQLite path** ([#3](https://github.com/tznthou/ccRecall/issues/3)) — previously an empty string.
- **`ccmem install-daemon` verifies startup** ([#4](https://github.com/tznthou/ccRecall/issues/4)) — polls launchctl for the PID and runs a one-shot `/health` probe, printing one of three states (running / crashed / indexing). Replaces the previous "verify manually with launchctl list" hand-off.

### Added

- **`ccmem install-hooks` / `ccmem uninstall-hooks`** ([#5](https://github.com/tznthou/ccRecall/issues/5)) — auto-configures Claude Code's SessionStart / SessionEnd hooks in `~/.claude/settings.json`, replacing the manual "compute `npm root -g`, hand-edit JSON" dance.
- **Tutorial "How It Runs in the Background" section** ([#6](https://github.com/tznthou/ccRecall/issues/6)) — explains daemon / watcher / 10-minute backstop / hooks so users stop asking "do I have to rescan periodically?".

### Internal

- First release through a fully working `tag push → OIDC → npm publish` pipeline.
  - `publish.yml` pinned to Node 24 — Node 22 / npm 10 silently fails the current Trusted Publishing handshake and npm returns a misleading `404 Not Found`.
  - `package.json` now declares `repository.url` matching the GitHub repo exactly — npm validates the signed provenance bundle against this field, mismatch returns `422 Unprocessable Entity`.
- 37 new tests (28 for `install-hooks`, 6 for daemon verify, 3 for `/health`). Total 433 passing across 27 files.

---

## [0.1.1] — 2026-04-18

**First public release.**

### Fixed

- **Fresh-clone test run now green** — `pnpm.onlyBuiltDependencies` auto-builds `better-sqlite3` + `esbuild`. Before this, pnpm v10 skipped the native binding build and 247 tests failed. First release where `git clone && pnpm install && pnpm test` goes 396/396 green.

### Changed

- **Contributor Covenant v2.1 vendored in full** — replaces the short-form stub so the Code of Conduct is self-contained and offline-readable.

### Status

Phase 1–4 complete: parser, data layer, MCP tools, metacognition (knowledge map), forgetting-curve compression, JSONL watcher, macOS LaunchAgent daemon. Cross-session recall verified against a live Claude Code session.

---

## [0.1.0]

Internal baseline — not published to npm.

Phases 1–4 implementation complete: 396 tests passing, Apache-2.0 licensed, repo made public on 2026-04-18.
