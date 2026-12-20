// SPDX-License-Identifier: Apache-2.0
//
// Guards scripts/backfill-extract.sh — the recovery path for sessions the argv
// ceiling already cost us (#120).
//
// The script re-runs extraction against transcripts Claude Code still holds on
// disk. That makes it a one-shot tool nobody watches closely, run once against
// real sessions and then forgotten, which is the worst possible place for a
// silent failure: the sessions it is meant to recover are gone from the
// telemetry log's perspective either way, whether it extracted them or died
// before `claude` ever started.
//
// All three tests here cover defects found by review BEFORE this script was
// first merged, each reproduced and then fixed:
//
//   1. `"${budget_args[@]}"` on an EMPTY array is an unbound-variable error
//      under `set -u` in bash 3.2 — which is what /bin/bash still is on macOS.
//      With no ANTHROPIC_API_KEY (the common case — most users are on a
//      subscription) the script aborted before claude ran. A `#!/usr/bin/env
//      bash` that resolves to a Homebrew bash 5 hides this completely, which is
//      how it passed a real run by hand.
//   2. The database path came from $CCRECALL_DB, while six other places in this
//      codebase read $CCRECALL_DB_PATH. Anyone who points that variable
//      elsewhere silently got the default, and a missing file reads as "0
//      existing memories" — so the script would re-extract over a session it
//      had already done, and miscount what it wrote.
//   3. `jq -r 'select(.cwd)'` without `-R`/`fromjson?` aborts at the first
//      unparseable line, hiding every cwd after it. The script then falls back
//      to $PWD and extracts the session against the wrong directory, reporting
//      nothing amiss.
//
// Each test runs the real script end to end against a stub `claude` and a temp
// HOME, and asserts on observable effects — what the stub received, which
// directory it ran in, whether it ran at all — rather than on the script's
// source text. A static assertion that the source "contains the right idiom"
// would have passed against defect 1 the moment the idiom was typed, without
// ever proving bash accepts it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, mkdir, writeFile, readFile, chmod, access, symlink, readdir } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const SCRIPT = path.join(__dirname, '..', 'scripts', 'backfill-extract.sh')

const SESSION_ID = '11111111-2222-3333-4444-666666666666'
const PROJECT_ID = '-tmp-ccrecall-backfill-fixture'

/**
 * The bash the script's shebang would pick, and the one that matters here.
 *
 * `/bin/bash` is 3.2.57 on macOS and 5.x on Linux, so the empty-array test below
 * only exercises the real defect on the macOS CI leg. That is stated rather than
 * hidden: on bash 4+ the assertion is vacuously true, and a test that cannot
 * fail is worth knowing about.
 */
const STOCK_BASH = '/bin/bash'

function bashMajor(binary: string): number {
  const r = spawnSync(binary, ['-c', 'echo "${BASH_VERSINFO[0]}"'], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  return Number((r.stdout || '').trim()) || 0
}

/**
 * Stub `claude`, first on PATH.
 *
 * Records the things the tests assert on: that it ran at all (defect 1), the
 * directory it ran in (defect 3), its argv (so a budget flag added by a leaked
 * ANTHROPIC_API_KEY would be visible rather than silently changing the shape
 * under test), and the two memory-hook switches it was started with. It then
 * writes a memory row itself, because the script counts writes by querying the
 * database before and after — a stub that wrote nothing would make every run
 * report "exited cleanly but wrote 0 memories".
 */
const STUB_CLAUDE = `#!/bin/sh
printf 'ran\\n' > "\${STUB_OUT}/ran.txt"
pwd > "\${STUB_OUT}/pwd.txt"
printf '%s\\0' "$@" > "\${STUB_OUT}/argv.nul"
printf '%s\\t%s\\n' "\${CCRECALL_SESSION_START_STRATEGY-<unset>}" "\${CCRECALL_PROMPT_RECALL-<unset>}" \\
  > "\${STUB_OUT}/hooks.env"
printf '%s\\n' "\${CLAUDE_CODE_EFFORT_LEVEL-<unset>}" > "\${STUB_OUT}/effort.env"
cat > "\${STUB_OUT}/stdin.txt"
printf '%s' "\${CCRECALL_HOOK_EXTRACT-<unset>}" > "$STUB_OUT/extract.env"
find "$TMPDIR" -type f -perm 0600 > "$STUB_OUT/captures"
printf '%s' "$STUB_RESPONSE"
if [ -n "$STUB_INTERRUPT" ]; then kill -TERM "$STUB_INTERRUPT"; fi
if [ -n "\${STUB_DB:-}" ]; then
  sqlite3 "\${STUB_DB}" \\
    "INSERT INTO memories (session_id, content, origin) VALUES ('\${STUB_SESSION_ID}', 'stub memory', 'agent-inferred');"
fi
exit 0
`

/** Minimal shape of what the script queries: COUNT(*) ... WHERE session_id = ?. */
const DB_SCHEMA = `
CREATE TABLE memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  content TEXT,
  origin TEXT
);
`

describe('backfill-extract.sh', () => {
  let home: string
  let stubBin: string
  let stubOut: string
  let dbPath: string
  let logPath: string
  let projectDir: string
  let runFrom: string

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'ccrecall-backfill-'))
    stubBin = path.join(home, 'bin')
    stubOut = path.join(home, 'stub-out')
    dbPath = path.join(home, 'test.db')
    logPath = path.join(home, 'extract.log.jsonl')
    projectDir = path.join(home, '.claude', 'projects', PROJECT_ID)
    // A directory that is NOT the cwd the script is invoked from, so "read the
    // cwd off the transcript" and "fell back to $PWD" cannot look the same.
    runFrom = path.join(home, 'run-from')

    await mkdir(path.join(home, 'tmp'))
    await mkdir(stubBin)
    await mkdir(stubOut)
    await mkdir(runFrom)
    await mkdir(projectDir, { recursive: true })

    const stub = path.join(stubBin, 'claude')
    await writeFile(stub, STUB_CLAUDE, 'utf8')
    await chmod(stub, 0o755)

    const r = spawnSync('sqlite3', [dbPath, DB_SCHEMA], { encoding: 'utf8', timeout: 30_000 })
    expect(r.status, `sqlite3 failed to create the fixture db: ${r.stderr}`).toBe(0)
  })

  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  /**
   * The one environment every subprocess here runs under.
   *
   * ANTHROPIC_API_KEY is deleted rather than merely unset in the parent: with it
   * present the script fills budget_args, and the empty-array defect — the whole
   * point of the first test — cannot occur. The BASH_ENV/ENV/BASH_FUNC_ removals
   * follow the same rule the wrapper's tests use: the running user's startup
   * files and exported shell functions must not reach a spawned shell.
   */
  function isolatedEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      PATH: `${stubBin}:${process.env.PATH}`,
      CCRECALL_EXTRACT_LOG: logPath,
      CCRECALL_DB_PATH: dbPath,
      TMPDIR: path.join(home, 'tmp'),
      CCRECALL_HOOK_DAILY_CAP_USD: '',
      CCRECALL_HOOK_EXTRACT: 'on',
      STUB_RESPONSE: '',
      STUB_INTERRUPT: '',
      TZ: 'Asia/Taipei',
      STUB_OUT: stubOut,
      STUB_DB: dbPath,
      STUB_SESSION_ID: SESSION_ID,
      ...extra,
    }
    delete env.ANTHROPIC_API_KEY
    delete env.BASH_ENV
    delete env.ENV
    delete env.NODE_OPTIONS
    delete env.CCRECALL_DB
    // Applied before `extra`'s values would be, so a test can still set it. A
    // Claude Code session's Bash tool passes its own effort down, and that
    // inherited value must not decide the effort assertions below. Nor must a
    // CCRECALL_EXTRACT_EFFORT the developer set for their own extractions.
    if (!('CLAUDE_CODE_EFFORT_LEVEL' in extra)) delete env.CLAUDE_CODE_EFFORT_LEVEL
    if (!('CCRECALL_EXTRACT_EFFORT' in extra)) delete env.CCRECALL_EXTRACT_EFFORT
    for (const k of Object.keys(env)) if (k.startsWith('BASH_FUNC_')) delete env[k]
    return env
  }

  function runScript(args: string[], env: NodeJS.ProcessEnv, bash = STOCK_BASH) {
    return spawnSync(bash, [SCRIPT, ...args], {
      encoding: 'utf8',
      cwd: runFrom,
      env,
      timeout: 120_000,
      input: '',
    })
  }

  async function writeTranscript(lines: string[]) {
    await writeFile(path.join(projectDir, `${SESSION_ID}.jsonl`), lines.join('\n') + '\n', 'utf8')
  }

  function msg(text: string, cwd?: string): string {
    const o: Record<string, unknown> = {
      type: 'user',
      uuid: 'aaaaaaaa-bbbb-cccc-dddd-000000000001',
      message: { content: [{ type: 'text', text }] },
    }
    if (cwd) o.cwd = cwd
    return JSON.stringify(o)
  }

  it.each([
    ['hook', '{"total_cost_usd":0.12,"result":"secret"}', 0.12],
    ['backfill', '{"total_cost_usd":0.12,"result":"secret"}', 0.12],
    ['hook', 'not JSON secret', null],
    ['backfill', '{"total_cost_usd":"secret"}', null],
  ] as const)('records %s cost privately from %s and disables recursive extraction', async (mode, response, costUsd) => {
    await writeTranscript([msg('fixture', runFrom)])
    const args = mode === 'hook' ? ['--hook', SESSION_ID] : [SESSION_ID]
    const r = runScript(args, isolatedEnv({ STUB_RESPONSE: response }))
    expect(r.status, r.stderr).toBe(0)
    const log = await readFile(logPath, 'utf8')
    expect(log + r.stdout + r.stderr).not.toContain('secret')
    expect(JSON.parse(log)).toMatchObject({ mode, sessionId: SESSION_ID, costUsd })
    const argv = (await readFile(path.join(stubOut, 'argv.nul'), 'utf8')).split('\0')
    expect(argv).toContain('--output-format')
    expect(argv[argv.indexOf('--output-format') + 1]).toBe('json')
    expect(await readFile(path.join(stubOut, 'extract.env'), 'utf8')).toBe('off')
    expect((await readFile(path.join(stubOut, 'captures'), 'utf8')).trim()).not.toBe('')
    expect(await readdir(path.join(home, 'tmp'))).toEqual([])
  })

  it('cleans up captured stdout on TERM', async () => {
    await writeTranscript([msg('fixture', runFrom)])
    const r = spawnSync(STOCK_BASH, ['-c', 'export STUB_INTERRUPT=$$; exec /bin/bash "$@"', '_', SCRIPT, SESSION_ID], {
      env: isolatedEnv({ STUB_RESPONSE: 'secret' }), cwd: runFrom, timeout: 10_000, input: '',
    })
    expect(r.status === 143 || r.signal === 'SIGTERM').toBe(true)
    expect((await readFile(path.join(stubOut, 'captures'), 'utf8')).trim()).not.toBe('')
    expect(await readdir(path.join(home, 'tmp'))).toEqual([])
  })

  it.each(['invalid-uuid', 'no-transcript', 'existing-memories', 'empty-transcript'])(
    'logs %s skips only in hook mode', async (skipped) => {
      const sessionId = skipped === 'invalid-uuid' ? 'oops' : SESSION_ID
      if (skipped !== 'no-transcript') await writeTranscript(skipped === 'empty-transcript' ? [] : [msg('fixture')])
      if (skipped === 'existing-memories') {
        expect(spawnSync('sqlite3', [dbPath, `INSERT INTO memories(session_id) VALUES ('${SESSION_ID}')`]).status).toBe(0)
      }
      expect(runScript([sessionId], isolatedEnv()).status).toBe(0)
      await expect(access(logPath)).rejects.toThrow()
      const r = runScript(['--hook', sessionId], isolatedEnv())
      expect(r.status, r.stderr).toBe(0)
      expect(JSON.parse(await readFile(logPath, 'utf8'))).toEqual({
        ts: expect.any(String), sessionId, mode: 'hook', skipped,
      })
      await expect(access(path.join(stubOut, 'ran.txt'))).rejects.toThrow()
    },
  )

  it.each([
    ['default at limit', '', 1, 1, true],
    ['decimal at limit', '0.80', 0.1, 0.7, true],
    ['custom above limit', '0.50', 0.3, 0.3, true],
    ['below limit', '0.50', 0.2, 0.2, false],
  ] as const)('counts only local-day hook costs — %s', async (_, cap, first, second, limited) => {
    await writeTranscript([msg('fixture', runFrom)])
    // Taipei local midnight falls on the previous UTC date.
    const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    const midnight = Date.parse(day + 'T00:00:00+08:00')
    const row = (time: number, costUsd: number, mode = 'hook') =>
      JSON.stringify({ ts: new Date(time).toISOString(), mode, costUsd })
    await writeFile(logPath, [
      row(midnight, first), 'garbage', row(midnight - 1, 99), row(midnight, 99, 'backfill'),
      JSON.stringify(JSON.parse(row(midnight, 99)), null, 2), 'null', row(midnight + 86_399_000, second), '',
    ].join('\n'))
    const r = runScript(['--hook', SESSION_ID], isolatedEnv({ CCRECALL_HOOK_DAILY_CAP_USD: cap }))
    expect(r.status, r.stderr).toBe(0)
    const last = JSON.parse((await readFile(logPath, 'utf8')).trim().split('\n').at(-1)!)
    if (limited) {
      expect(last).toEqual({ ts: expect.any(String), sessionId: SESSION_ID, mode: 'hook', skipped: 'daily-cap' })
      await expect(access(path.join(stubOut, 'ran.txt'))).rejects.toThrow()
      expect(runScript([SESSION_ID], isolatedEnv({ CCRECALL_HOOK_DAILY_CAP_USD: cap })).status).toBe(0)
    } else {
      expect(last).toMatchObject({ mode: 'hook', exitCode: 0 })
    }
    await expect(access(path.join(stubOut, 'ran.txt'))).resolves.toBeUndefined()
  })

  it('treats a missing log as zero spend even with a zero daily cap', async () => {
    await writeTranscript([msg('fixture')])
    const r = runScript(['--hook', SESSION_ID], isolatedEnv({ CCRECALL_HOOK_DAILY_CAP_USD: '0' }))
    expect(r.status, r.stderr).toBe(0)
    expect(JSON.parse(await readFile(logPath, 'utf8')).skipped).toBe('daily-cap')
    await expect(access(path.join(stubOut, 'ran.txt'))).rejects.toThrow()
  })

  it('reaches claude under the stock /bin/bash with no ANTHROPIC_API_KEY', async () => {
    // Defect 1. Under bash 3.2 + `set -u`, expanding an EMPTY array as
    // "${a[@]}" is an unbound-variable error, so the script died at the claude
    // invocation itself — before the subprocess, with the loop's own error
    // handling never reached. What has to hold is simply that claude ran.
    const major = bashMajor(STOCK_BASH)
    await writeTranscript([msg('hello from the fixture session', runFrom)])

    const r = runScript([SESSION_ID], isolatedEnv())

    await expect(
      access(path.join(stubOut, 'ran.txt')),
      `claude never ran under ${STOCK_BASH} (bash ${major}). stdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
    ).resolves.toBeUndefined()
    expect(r.stderr).not.toMatch(/unbound variable/)
    expect(r.status).toBe(0)

    // The budget flag must be absent, not merely harmless: its presence would
    // mean an API key leaked into the environment and this test never exercised
    // the empty-array path at all.
    const argv = (await readFile(path.join(stubOut, 'argv.nul'), 'utf8')).split('\0')
    expect(argv).not.toContain('--max-budget-usd')

    if (major >= 4) {
      // Not a failure — a statement of what this run did and did not prove, so
      // a green tick on a Linux runner is not mistaken for coverage of 3.2.
      console.warn(
        `[backfill-extract] ${STOCK_BASH} is bash ${major}; the empty-array defect ` +
          'only manifests on bash 3.2 (macOS). This assertion was vacuous on this runner.',
      )
    }
  })

  it('runs extraction with both memory hooks switched off, whatever the caller exported', async () => {
    // A backfill run is a headless Claude Code session like the wrapper's, so
    // without the switches ccRecall's own hooks inject memories into it. The
    // caller exports other values to prove the script overrides them rather
    // than happening to inherit an unset variable.
    await writeTranscript([msg('a session to backfill', runFrom)])

    const r = runScript(
      [SESSION_ID],
      isolatedEnv({ CCRECALL_SESSION_START_STRATEGY: 'startup-v1', CCRECALL_PROMPT_RECALL: 'on' }),
    )
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    const [strategy, promptRecall] = (await readFile(path.join(stubOut, 'hooks.env'), 'utf8'))
      .trim()
      .split('\t')
    expect(strategy).toBe('off')
    expect(promptRecall).toBe('off')
  })

  it('runs extraction at high effort, whatever the caller exported', async () => {
    // CLAUDE_CODE_EFFORT_LEVEL outranks --effort, so a caller exporting max
    // (as one user's ~/.zshrc did) ran every extraction at max: 261-355 s of
    // mostly thinking, against 26-40 s at high for the same transcripts.
    //
    // CCRECALL_EXTRACT_EFFORT is unset here, and the script runs under its own
    // `set -u`, so this is also the case that reads an unset variable.
    await writeTranscript([msg('a session to backfill', runFrom)])

    const r = runScript([SESSION_ID], isolatedEnv({ CLAUDE_CODE_EFFORT_LEVEL: 'max' }))
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    expect((await readFile(path.join(stubOut, 'effort.env'), 'utf8')).trim()).toBe('high')
    expect(r.stdout).toMatch(/ccRecall backfill — 1 session\(s\) \(effort high\)/)
  })

  it('runs extraction at the level CCRECALL_EXTRACT_EFFORT names, and says which', async () => {
    // The same knob the wrapper reads, through the same helper, so a backfill
    // and the run it stands in for start at the same level.
    await writeTranscript([msg('a session to backfill', runFrom)])

    const r = runScript(
      [SESSION_ID],
      isolatedEnv({ CLAUDE_CODE_EFFORT_LEVEL: 'max', CCRECALL_EXTRACT_EFFORT: 'medium' }),
    )
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    expect((await readFile(path.join(stubOut, 'effort.env'), 'utf8')).trim()).toBe('medium')
    expect(r.stdout).toMatch(/ccRecall backfill — 1 session\(s\) \(effort medium\)/)
  })

  it('falls back to high, and says so, when CCRECALL_EXTRACT_EFFORT is not a level', async () => {
    await writeTranscript([msg('a session to backfill', runFrom)])

    const r = runScript([SESSION_ID], isolatedEnv({ CCRECALL_EXTRACT_EFFORT: 'hgih' }))
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    expect((await readFile(path.join(stubOut, 'effort.env'), 'utf8')).trim()).toBe('high')
    expect(r.stdout).toMatch(/\(effort high\)/)
    expect(r.stderr).toContain('CCRECALL_EXTRACT_EFFORT must be one of ')
    expect(r.stderr).not.toContain('hgih')
  })

  it("starts extraction with only ccRecall's MCP server and the two tools it uses", async () => {
    // Same shape as the wrapper's run: no --dangerously-skip-permissions, no
    // built-in tools, no other MCP server, and anything off the allowlist
    // refused rather than prompted for.
    await writeTranscript([msg('a session to backfill', runFrom)])

    const r = runScript([SESSION_ID], isolatedEnv())
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    // The file ends in a NUL, so the last split element is not an argument.
    const argv = (await readFile(path.join(stubOut, 'argv.nul'), 'utf8')).split('\0').slice(0, -1)
    const after = (flag: string) => {
      const i = argv.indexOf(flag)
      expect(i, `${flag} missing from argv: ${JSON.stringify(argv)}`).toBeGreaterThanOrEqual(0)
      return argv[i + 1]
    }
    expect(argv).not.toContain('--dangerously-skip-permissions')
    expect(argv).toContain('--strict-mcp-config')
    expect(Object.keys(JSON.parse(after('--mcp-config')).mcpServers)).toEqual(['ccrecall'])
    expect(after('--tools')).toBe('')
    expect(after('--allowedTools')).toBe('mcp__ccrecall__recall_save,mcp__ccrecall__recall_query')
    expect(after('--permission-mode')).toBe('dontAsk')
    expect(argv).toContain('--disable-slash-commands')
  })

  it('finds its siblings when reached through a symlink, as an npm bin entry is', async () => {
    // Installed from npm, this script is reached through ~/.npm-global/bin/
    // ccmem-backfill — a symlink. `dirname "${BASH_SOURCE[0]}"` on a symlink
    // lands in the bin directory, where post-session-extract.sh and
    // extraction-prompt.md are not, so the script died at "wrapper not found"
    // on the only path an installed user has. Running it from a checkout — the
    // only way it had ever been run — never touches that.
    //
    // Asserted through a real invocation rather than by inspecting the path
    // logic: reaching "no session ids given" proves it got past BOTH the
    // wrapper check and the jq-filter scrape, each of which needs SCRIPT_DIR
    // to be right.
    const linkDir = path.join(home, 'fake-npm-bin')
    await mkdir(linkDir)
    const link = path.join(linkDir, 'ccmem-backfill')
    await symlink(SCRIPT, link)

    const r = spawnSync(STOCK_BASH, [link], {
      encoding: 'utf8',
      cwd: runFrom,
      env: isolatedEnv(),
      timeout: 60_000,
      input: '',
    })

    const out = `${r.stdout}${r.stderr}`
    expect(out, 'SCRIPT_DIR resolved to the symlink directory').not.toContain('wrapper not found')
    expect(out).not.toContain('extraction-prompt.md not found')
    expect(out).not.toContain('could not extract the jq transcript filter')
    expect(out).toContain('no session ids given')
  })

  it('prints the whole of Usage, Options and Environment for --help, and none of the rationale', () => {
    // --help prints a fixed line range of the script's own header, so a header
    // line added or removed shifts what it shows. The first version of the
    // Environment block was cut off mid-entry by exactly that.
    const r = spawnSync(STOCK_BASH, [SCRIPT, '--help'], {
      encoding: 'utf8',
      cwd: runFrom,
      env: isolatedEnv(),
      timeout: 30_000,
      input: '',
    })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('# Usage')
    expect(r.stdout).toContain('--from-log-all')
    expect(r.stdout).toContain('--hook')
    expect(r.stdout).toContain('CCRECALL_HOOK_DAILY_CAP_USD')
    expect(r.stdout).toContain('CCRECALL_EXTRACT_EFFORT')
    expect(r.stdout).toContain('CCRECALL_EXTRACT_MAX_BUDGET_USD')
    expect(r.stdout.trimEnd()).toMatch(/raise it to run at max$/)
    expect(r.stdout).not.toContain('Why this exists')
  })

  it('declares the script as a bin entry, which is what makes it executable once installed', async () => {
    // Not cosmetic, and not something the repo's own file mode can cover:
    // `pnpm publish` NORMALISES modes in the tarball — anything not in `bin`
    // ships 644 no matter what git records, and `bin` paths ship 755. Verified
    // against the published 0.8.1 tarball, where this script was 644 and
    // unrunnable, while dist/index.js (a bin entry) was 755.
    //
    // So this one line in package.json is the entire mechanism. A static
    // assertion is the right shape here precisely because the behaviour it
    // guards happens inside npm, at install time, where a test cannot reach.
    const pkg = JSON.parse(
      await readFile(path.join(__dirname, '..', 'package.json'), 'utf8'),
    ) as { bin?: Record<string, string> }
    expect(pkg.bin?.['ccmem-backfill']).toBe('./scripts/backfill-extract.sh')
  })

  it('reads the database path from CCRECALL_DB_PATH, like the rest of the codebase', async () => {
    // Defect 2. Seed one memory for this session: with the path read correctly
    // the script sees it and skips. Reading $CCRECALL_DB instead means the
    // default path under the temp HOME, which does not exist — existing reads
    // as 0 and the script re-extracts over a session already done.
    const seed = spawnSync(
      'sqlite3',
      [dbPath, `INSERT INTO memories (session_id, content, origin) VALUES ('${SESSION_ID}', 'pre-existing', 'explicit');`],
      { encoding: 'utf8', timeout: 30_000 },
    )
    expect(seed.status, seed.stderr).toBe(0)

    await writeTranscript([msg('a session that was already extracted', runFrom)])

    const r = runScript([SESSION_ID], isolatedEnv())

    expect(r.stdout).toMatch(/already has 1 memories/)
    await expect(access(path.join(stubOut, 'ran.txt'))).rejects.toThrow()
  })

  it('still finds the session cwd when an earlier transcript line is unparseable', async () => {
    // Defect 3. The only line carrying a cwd sits AFTER an unparseable one. A
    // non-tolerant jq aborts at the bad line and never reaches it, leaving the
    // script to fall back to $PWD — so asserting on the directory claude ran in
    // separates the two outcomes. Claude Code's own parser is tolerant by
    // project rule; a transcript with a truncated final write is the ordinary
    // way this shows up.
    const sessionCwd = path.join(home, 'the-real-session-cwd')
    await mkdir(sessionCwd)
    await writeTranscript([
      msg('first message, no cwd on this line'),
      'THIS LINE IS NOT JSON',
      msg('second message', sessionCwd),
    ])

    const r = runScript([SESSION_ID], isolatedEnv())
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    const ranIn = (await readFile(path.join(stubOut, 'pwd.txt'), 'utf8')).trim()
    // realpath both sides: macOS /tmp is a symlink to /private/tmp, so `pwd` in
    // the stub reports the resolved path while the fixture holds the symlinked
    // one. Comparing the raw strings fails for a reason that has nothing to do
    // with what is being tested.
    const resolved = spawnSync(STOCK_BASH, ['-c', `cd "${sessionCwd}" && pwd`], {
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(ranIn).toBe(resolved.stdout.trim())
    expect(ranIn).not.toBe(runFrom)
  })

  it('sends the transcript the wrapper builds, absorbed messages and side-agent notes included', async () => {
    // The script has no filter of its own: it lifts the wrapper's with
    // `declare -f`. A fixture whose only distinctive turns go through the
    // branches added 2026-10-15 shows the lifted copy is the current one, end
    // to end, rather than merely that the lift did not fail.
    await writeTranscript([
      msg('first turn', runFrom),
      JSON.stringify({
        type: 'attachment',
        uuid: 'aaaaaaaa-bbbb-cccc-dddd-000000000002',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'sent while busy', origin: { kind: 'human' } },
      }),
      JSON.stringify({
        type: 'attachment',
        uuid: 'aaaaaaaa-bbbb-cccc-dddd-000000000003',
        attachment: {
          type: 'queued_command',
          commandMode: 'prompt',
          prompt: 'Here is a note offered by a side agent:\n\n> check the locale',
          origin: { kind: 'human' },
        },
      }),
    ])

    const r = runScript([SESSION_ID], isolatedEnv())
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    const sent = await readFile(path.join(stubOut, 'stdin.txt'), 'utf8')
    expect(sent).toContain('--- human [aaaaaaaa-bbbb-cccc-dddd-000000000002] ---\nsent while busy')
    expect(sent).toContain('--- side-agent note [aaaaaaaa-bbbb-cccc-dddd-000000000003] ---')
  })

  it('leaves skill bodies out and keeps what the user typed with the command, as the wrapper does', async () => {
    // Same end-to-end check for the isMeta exclusion added 2026-10-19.
    await writeTranscript([
      msg('first turn', runFrom),
      JSON.stringify({
        type: 'user',
        uuid: 'aaaaaaaa-bbbb-cccc-dddd-000000000004',
        origin: { kind: 'human' },
        message: {
          content: '<command-message>example-skill</command-message>\n<command-name>/example-skill</command-name>\n<command-args>only the parser</command-args>',
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'aaaaaaaa-bbbb-cccc-dddd-000000000005',
        isMeta: true,
        message: { content: [{ type: 'text', text: 'Base directory for this skill: /tmp/skills/example-skill\n\n# Example Skill\n\nSKILL BODY LINE' }] },
      }),
    ])

    const r = runScript([SESSION_ID], isolatedEnv())
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0)

    const sent = await readFile(path.join(stubOut, 'stdin.txt'), 'utf8')
    expect(sent).toContain('<command-args>only the parser</command-args>')
    expect(sent).not.toContain('SKILL BODY LINE')
  })
})
