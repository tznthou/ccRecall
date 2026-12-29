# Security Policy

## Threat model

ccRecall is a **local-only** memory service for Claude Code. The threat model
assumes:

- **Trust boundary**: the machine the daemon runs on. Other users on the same
  machine, or remote attackers with a foothold on the loopback interface, are
  out of scope — they already own more than this daemon can protect.
- **Network surface**: HTTP server binds to `127.0.0.1` only. Mutating and
  introspection endpoints require a loopback `Origin` header. No authentication
  beyond loopback gating — the assumption is that if something non-local can
  reach `127.0.0.1:7749`, the host is already compromised.
- **Filesystem**: ccRecall is **read-only** against `~/.claude/`, with one
  exception that you trigger yourself: `ccmem install-hooks` and
  `ccmem uninstall-hooks` edit the hook entries in `~/.claude/settings.json`
  and leave a timestamped backup of the existing file next to it. The daemon,
  the hooks and the MCP server never write there. By default, ccRecall's own
  data (database, telemetry logs, integrity alerts) goes to `~/.ccrecall/`. On
  macOS, `ccmem install-daemon` also writes a LaunchAgent plist under
  `~/Library/LaunchAgents/` and sends the daemon's logs to
  `~/Library/Logs/ccrecall/`.
- **External network**: the daemon, the hooks and the MCP server make no
  outbound connection of their own. ccRecall does not phone home or fetch
  updates, and its hooks only call `127.0.0.1`. Your data does reach Claude
  through Claude Code, which makes the connection, in two ways:
  - **Memories used in a session.** What the hooks inject and the MCP tools
    return becomes part of your Claude Code conversation, and is sent like the
    rest of it.
  - **Memory extraction.** This runs `claude -p` on a finished session. Three
    things start it:
    - The SessionEnd hook, when an Orca chat ends. This is **on by default once
      the hooks are installed**; set `CCRECALL_HOOK_EXTRACT=off` to turn it off.
      Orca workers and terminal sessions are skipped.
    - `ccrecall-extract`, when a session you started with it ends. It exists only
      if you source `scripts/post-session-extract.sh` in your shell. Set
      `CCRECALL_SKIP_EXTRACT=1` to skip extraction.
    - `ccmem-backfill` (`scripts/backfill-extract.sh`), when you run it.
      `--dry-run` sends nothing.

    Each run sends the text of the conversation: your messages, Claude's
    replies, and notes or messages from other agents. `ccrecall-extract` sends up
    to the first 200,000 bytes; the other two send up to the last 600,000. When
    an Orca chat was extracted before and then resumed, only the new part is
    sent, with up to 20,000 bytes of what came before it and the memories already
    saved from that chat.
    Tool calls, tool results and thinking are left out, but the text is **not
    redacted**, so a secret typed into the chat is sent too. The run also sends
    the session ID, message IDs, the project ID (made from the project's folder
    path), the date and the extraction instructions. The model can search your
    stored memories during the run, and those results are sent as well. Claude
    Code may add context of its own.
- **Dependencies**: `better-sqlite3`, `chokidar`, `@modelcontextprotocol/sdk`,
  `zod`. See `package.json` for exact versions; `pnpm-lock.yaml` is authoritative.

### What ccRecall defends against

- Log injection — user-supplied content (session summaries, JSONL parse errors)
  is scrubbed before reaching `console.warn`/`console.error` (`scrubErrorMessage`
  helper, `src/core/log-safe.ts`).
- FTS5 query injection — user-supplied recall queries are quoted per-token
  before hitting the SQLite full-text index.
- NaN/infinity ranking hijack — effective-confidence SQL returns NULL instead
  of NaN so malformed decay inputs can't sort to the top of results.
- LaunchAgent clobbering — the installer refuses to touch a plist that isn't
  already ccRecall-managed (Label check + symlink rejection).
- Request-body DoS — 1 MB cap on HTTP body reads.

### What ccRecall does **not** defend against

- Local privilege escalation: if a local attacker can write to
  `~/.claude/projects/`, they can craft JSONL that indexes into memories.
  ccRecall treats the Claude Code working directory as trusted input.
- Multi-user machines: if another user on the same machine can reach
  `127.0.0.1:7749`, they can read recall data. Use a user-scoped firewall
  or run each user's daemon under a distinct port if this matters.
- Time-of-check / time-of-use races on the LaunchAgent installer: there is a
  microsecond-level window between `lstat` and `writeFile`. If an attacker
  can already write to `~/Library/LaunchAgents/`, they have other easier
  paths.

## Reporting a vulnerability

**Do not open a public GitHub issue.**

Report privately to `tznthou@gmail.com` with:

1. A description of the issue and what attacker capability is needed.
2. Reproducible steps or a proof-of-concept.
3. Your assessment of severity (Critical / High / Medium / Low).

I will acknowledge within 7 days and aim to land a fix within 30 days for
Critical/High issues. I can't offer a bug bounty — this is a hobby-scale
project — but I will credit reporters in the changelog unless you prefer
anonymity.

## Scope

In scope:

- `src/` production code
- `hooks/` Claude Code hooks
- `docs/` (for instructions that, if followed, would expose users)
- `package.json` dependency choices

Out of scope:

- Tests under `tests/` (not shipped to users)
- CI configuration
- Documentation typos or style issues — use regular issues/PRs
- Vulnerabilities in third-party dependencies (report upstream; I will update
  the pin once a fix is available)
