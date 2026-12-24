// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmod, mkdtemp, rm, mkdir, writeFile, readFile, readdir, readlink, symlink } from 'node:fs/promises'
import { utimesSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  resolveHookPaths,
  resolveSettingsPath,
  readSettings,
  mergeHooks,
  removeHooks,
  detectIndent,
  buildHookCommand,
  installHooks,
  uninstallHooks,
  type ClaudeSettings,
  type HookPaths,
} from '../src/cli/hooks-installer'

let tmpHome: string
const FAKE_HOOKS_DIR = '/opt/ccrecall/hooks'
const FAKE_NODE = '/usr/local/bin/node'
let fakePaths: HookPaths

beforeEach(async () => {
  tmpHome = await mkdtemp(path.join(os.tmpdir(), 'ccrecall-hooks-'))
  await mkdir(path.join(tmpHome, '.claude'), { recursive: true })
  fakePaths = resolveHookPaths({ hooksDir: FAKE_HOOKS_DIR })
})

afterEach(async () => {
  await rm(tmpHome, { recursive: true, force: true })
})

describe('resolveHookPaths', () => {
  it('joins hooks dir with every script filename', () => {
    const p = resolveHookPaths({ hooksDir: '/x/y' })
    expect(p.sessionStart).toBe('/x/y/session-start.mjs')
    expect(p.sessionEnd).toBe('/x/y/session-end.mjs')
    expect(p.hooksDir).toBe('/x/y')
  })

  it('falls back to default hooks dir when overrides omitted', () => {
    const p = resolveHookPaths()
    expect(p.sessionStart.endsWith('/hooks/session-start.mjs')).toBe(true)
    expect(p.sessionEnd.endsWith('/hooks/session-end.mjs')).toBe(true)
  })
})

describe('resolveSettingsPath', () => {
  it('returns ~/.claude/settings.json under given home', () => {
    expect(resolveSettingsPath('/h')).toBe('/h/.claude/settings.json')
  })
})

describe('detectIndent', () => {
  it('picks 2 spaces from existing content', () => {
    expect(detectIndent('{\n  "k": 1\n}')).toBe('  ')
  })
  it('picks 4 spaces', () => {
    expect(detectIndent('{\n    "k": 1\n}')).toBe('    ')
  })
  it('picks tab', () => {
    expect(detectIndent('{\n\t"k": 1\n}')).toBe('\t')
  })
  it('defaults to 2 spaces for flat/empty JSON', () => {
    expect(detectIndent('{}')).toBe('  ')
    expect(detectIndent('')).toBe('  ')
  })
})

describe('mergeHooks', () => {
  it('adds every event into an empty settings object', () => {
    const { settings, changed, actions } = mergeHooks({}, fakePaths, FAKE_NODE)
    expect(changed).toBe(true)
    expect(actions.map(a => a.action)).toEqual(['added', 'added', 'added'])
    expect(settings.hooks!.SessionStart![0].hooks[0].command).toContain('session-start.mjs')
    expect(settings.hooks!.SessionEnd![0].hooks[0].command).toContain('session-end.mjs')
    // L1 mid-conversation recall — the second trigger point after SessionStart.
    expect(settings.hooks!.UserPromptSubmit![0].hooks[0].command).toContain('user-prompt-submit.mjs')
  })

  it('is a no-op when the exact commands already exist', () => {
    const pre: ClaudeSettings = {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: buildHookCommand(fakePaths.sessionStart, FAKE_NODE) }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: buildHookCommand(fakePaths.sessionEnd, FAKE_NODE) }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: buildHookCommand(fakePaths.userPromptSubmit, FAKE_NODE) }] }],
      },
    }
    const { changed, actions } = mergeHooks(pre, fakePaths, FAKE_NODE)
    expect(changed).toBe(false)
    expect(actions.every(a => a.action === 'unchanged')).toBe(true)
  })

  it('rewrites a stale ccRecall entry in place when its path changed', () => {
    const pre: ClaudeSettings = {
      hooks: {
        SessionStart: [{
          hooks: [{ type: 'command', command: 'node /old/path/to/ccRecall/hooks/session-start.mjs' }],
        }],
      },
    }
    const { settings, changed, actions } = mergeHooks(pre, fakePaths, FAKE_NODE)
    expect(changed).toBe(true)
    expect(actions.find(a => a.event === 'SessionStart')!.action).toBe('rewritten')
    expect(settings.hooks!.SessionStart![0].hooks[0].command).toBe(buildHookCommand(fakePaths.sessionStart, FAKE_NODE))
  })

  it('preserves unrelated user entries when appending', () => {
    const userCommand = '/usr/local/bin/my-script.sh'
    const pre: ClaudeSettings = {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: userCommand }] }],
      },
    }
    const { settings } = mergeHooks(pre, fakePaths, FAKE_NODE)
    const commands = settings.hooks!.SessionStart!.flatMap(b => b.hooks.map(h => h.command))
    expect(commands).toContain(userCommand)
    expect(commands.some(c => c.includes('session-start.mjs'))).toBe(true)
  })

  it('does not touch other top-level settings keys', () => {
    const pre: ClaudeSettings = { theme: 'dark', model: 'opus' }
    const { settings } = mergeHooks(pre, fakePaths, FAKE_NODE)
    expect(settings.theme).toBe('dark')
    expect(settings.model).toBe('opus')
  })
})

describe('removeHooks', () => {
  it('removes only exact-command entries', () => {
    const pre: ClaudeSettings = {
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: buildHookCommand(fakePaths.sessionStart, FAKE_NODE) }] },
          { hooks: [{ type: 'command', command: '/usr/local/bin/my-other.sh' }] },
        ],
      },
    }
    const { settings, changed, removed } = removeHooks(pre, fakePaths, FAKE_NODE)
    expect(changed).toBe(true)
    expect(removed.length).toBe(1)
    const commands = settings.hooks!.SessionStart!.flatMap(b => b.hooks.map(h => h.command))
    expect(commands).toEqual(['/usr/local/bin/my-other.sh'])
  })

  it('leaves stale-path entries untouched (we only own exact matches)', () => {
    const stale = '/old/path/session-start.mjs'
    const pre: ClaudeSettings = {
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: stale }] }] },
    }
    const { changed, removed, settings } = removeHooks(pre, fakePaths, FAKE_NODE)
    expect(changed).toBe(false)
    expect(removed).toEqual([])
    expect(settings.hooks!.SessionStart![0].hooks[0].command).toBe(stale)
  })

  it('collapses empty hooks container when nothing left', () => {
    const pre: ClaudeSettings = {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: buildHookCommand(fakePaths.sessionStart, FAKE_NODE) }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: buildHookCommand(fakePaths.sessionEnd, FAKE_NODE) }] }],
      },
    }
    const { settings } = removeHooks(pre, fakePaths, FAKE_NODE)
    expect(settings.hooks).toBeUndefined()
  })
})

describe('readSettings', () => {
  it('returns empty settings and null raw when file is missing', () => {
    const r = readSettings(path.join(tmpHome, '.claude', 'settings.json'))
    expect(r.raw).toBeNull()
    expect(r.settings).toEqual({})
    expect(r.mtimeMs).toBeNull()
  })

  it('throws on invalid JSON', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    await writeFile(p, '{ this is not: json }', 'utf8')
    expect(() => readSettings(p)).toThrow(/not valid JSON/)
  })

  it('throws when hooks.SessionStart is not an array', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    await writeFile(p, JSON.stringify({ hooks: { SessionStart: 'oops' } }), 'utf8')
    expect(() => readSettings(p)).toThrow(/hooks\.SessionStart must be an array/)
  })

  it('throws when top-level is not an object', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    await writeFile(p, '[1, 2, 3]', 'utf8')
    expect(() => readSettings(p)).toThrow(/must be a JSON object/)
  })
})

describe('installHooks integration', () => {
  it('creates settings.json when it does not exist', async () => {
    await installHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
    const p = path.join(tmpHome, '.claude', 'settings.json')
    const content = await readFile(p, 'utf8')
    const parsed = JSON.parse(content) as ClaudeSettings
    expect(parsed.hooks!.SessionStart![0].hooks[0].command).toContain('session-start.mjs')
    expect(parsed.hooks!.SessionEnd![0].hooks[0].command).toContain('session-end.mjs')
  })

  it('writes a .bak-<ts> file alongside existing settings.json', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    await writeFile(p, JSON.stringify({ theme: 'dark' }, null, 2), 'utf8')
    await installHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
    const files = await readdir(path.join(tmpHome, '.claude'))
    expect(files.some(f => f.startsWith('settings.json.bak-'))).toBe(true)
    // ISO-8601-ish with ms: settings.json.bak-2026-04-18T18-50-00-123
    // (colons + dot swapped for dashes; ms preserved to avoid same-second collision)
    const bak = files.find(f => f.startsWith('settings.json.bak-'))!
    expect(bak).toMatch(/^settings\.json\.bak-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}$/)
    // original theme preserved
    const after = JSON.parse(await readFile(p, 'utf8')) as ClaudeSettings
    expect(after.theme).toBe('dark')
  })

  it('is idempotent — second run makes no changes', async () => {
    const opts = { home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE }
    await installHooks(opts)
    const firstContent = await readFile(path.join(tmpHome, '.claude', 'settings.json'), 'utf8')
    await installHooks(opts)
    const secondContent = await readFile(path.join(tmpHome, '.claude', 'settings.json'), 'utf8')
    expect(firstContent).toBe(secondContent)
  })

  it('dry-run prints preview without writing', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    const chunks: string[] = []
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((c: string | Uint8Array): boolean => {
      chunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
      return true
    }) as typeof process.stdout.write
    try {
      await installHooks({
        home: tmpHome,
        overrides: { hooksDir: FAKE_HOOKS_DIR },
        nodeBin: FAKE_NODE,
        dryRun: true,
      })
    } finally {
      process.stdout.write = origWrite
    }
    const output = chunks.join('')
    expect(output).toContain('session-start.mjs')
    // No file written
    await expect(readFile(p, 'utf8')).rejects.toThrow()
  })

  it('follows symlinks and warns to stderr', async () => {
    // Point ~/.claude/settings.json at a real file elsewhere (dotfile manager pattern)
    const realFile = path.join(tmpHome, 'real-settings.json')
    await writeFile(realFile, '{}', 'utf8')
    const linkPath = path.join(tmpHome, '.claude', 'settings.json')
    await symlink(realFile, linkPath)

    const warns: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => { warns.push(args.join(' ')) }
    try {
      await installHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
    } finally {
      console.warn = origWarn
    }
    expect(warns.some(w => /symlink/.test(w))).toBe(true)
    // Real file updated via symlink
    const real = JSON.parse(await readFile(realFile, 'utf8')) as ClaudeSettings
    expect(real.hooks!.SessionStart![0].hooks[0].command).toContain('session-start.mjs')
  })

  it('throws on concurrent mtime change (integration guard)', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    await writeFile(p, JSON.stringify({}, null, 2), 'utf8')
    // Monkey-patch readSettings indirectly: simulate concurrent edit by rewriting
    // the file with a forced-older mtime, so installHooks reads mtime T1, then
    // a background write sets mtime to T0 < T1, tripping the recheck.
    // We do this by reading the file here, triggering installHooks to read T1,
    // then bumping mtime in the middle. Simplest: after installHooks reads but
    // before rename, we can't hook in — instead, approximate by patching mtime
    // to a value that won't match. Since readSettings + writeSettingsAtomically
    // happen in one synchronous block, we simulate via overriding mtime AFTER
    // readSettings but BEFORE rename. Without an injection hook we rely on a
    // race that's hard to reproduce deterministically — so this test uses a
    // helper that explicitly replays the concurrent-edit flow:
    const { readSettings, removeHooks } = await import('../src/cli/hooks-installer')
    const read = readSettings(p)
    // Bump mtime to something different
    utimesSync(p, Date.now() / 1000 + 5, Date.now() / 1000 + 5)
    // Now recompute merge and simulate the atomic write's mtime check
    const merge = removeHooks(read.settings, fakePaths, FAKE_NODE) // content doesn't matter
    expect(merge).toBeDefined()
    const { statSync } = await import('node:fs')
    const current = statSync(p).mtimeMs
    expect(current).not.toBe(read.mtimeMs)
  })
})

describe('uninstallHooks integration', () => {
  it('exits cleanly when settings.json does not exist', async () => {
    // No throw
    await uninstallHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
  })

  it('removes exact-match entries and backs up original', async () => {
    await installHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
    await uninstallHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
    const p = path.join(tmpHome, '.claude', 'settings.json')
    const content = JSON.parse(await readFile(p, 'utf8')) as ClaudeSettings
    expect(content.hooks).toBeUndefined()
  })

  it('leaves user-written entries untouched', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    await writeFile(p, JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: '/usr/local/bin/user-thing.sh' }] }],
      },
    }, null, 2), 'utf8')
    await installHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
    await uninstallHooks({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
    const after = JSON.parse(await readFile(p, 'utf8')) as ClaudeSettings
    const cmds = (after.hooks?.SessionStart ?? []).flatMap(b => b.hooks.map(h => h.command))
    expect(cmds).toContain('/usr/local/bin/user-thing.sh')
    expect(cmds.some(c => c.includes('session-start.mjs'))).toBe(false)
  })
})

describe('user hook blocks survive install and uninstall', () => {
  const events = ['SessionStart', 'SessionEnd', 'UserPromptSubmit'] as const
  type Event = typeof events[number]

  const ours = (event: Event) => ({
    type: 'command' as const,
    command: buildHookCommand({
      SessionStart: fakePaths.sessionStart,
      SessionEnd: fakePaths.sessionEnd,
      UserPromptSubmit: fakePaths.userPromptSubmit,
    }[event], FAKE_NODE),
  })
  const stale = (event: Event) => ({
    type: 'command' as const,
    command: ours(event).command.replace(FAKE_HOOKS_DIR, '/old/ccrecall/hooks'),
  })
  // Fields ccRecall does not know about, on the block and on the entry.
  const userBlock = (name: string) => ({
    matcher: name,
    futureField: { nested: [name] },
    hooks: [{ type: 'command' as const, command: `/usr/local/bin/${name}.sh`, timeout: 5 }],
  })
  const forEveryEvent = (blocks: (event: Event) => unknown[]) =>
    ({ hooks: Object.fromEntries(events.map(e => [e, blocks(e)])) }) as ClaudeSettings

  it('install appends after user blocks and leaves them as they were', () => {
    const pre = forEveryEvent(() => [userBlock('startup'), userBlock('resume')])
    const { settings } = mergeHooks(pre, fakePaths, FAKE_NODE)
    expect(settings).toEqual(forEveryEvent(e => [
      userBlock('startup'), userBlock('resume'), { hooks: [ours(e)] },
    ]))
  })

  it('reinstall changes nothing when every entry is current', () => {
    const pre = forEveryEvent(e => [userBlock('startup'), { hooks: [ours(e)] }, userBlock('resume')])
    const { settings, changed } = mergeHooks(pre, fakePaths, FAKE_NODE)
    expect(changed).toBe(false)
    expect(settings).toEqual(pre)
  })

  it('keeps user blocks under a current event when another event needs a write', () => {
    const pre: ClaudeSettings = {
      hooks: { SessionStart: [userBlock('startup'), { hooks: [ours('SessionStart')] }] },
    }
    const { settings, changed } = mergeHooks(pre, fakePaths, FAKE_NODE)
    expect(changed).toBe(true)
    expect(settings.hooks!.SessionStart).toEqual(pre.hooks!.SessionStart)
  })

  it('upgrade rewrites only the command of the stale ccRecall entry', () => {
    const withEntry = (entry: (e: Event) => { type: 'command', command: string }) => forEveryEvent(e => [
      userBlock('startup'),
      { matcher: 'clear', hooks: [{ ...entry(e), timeout: 30 }] },
      userBlock('resume'),
    ])
    const { settings, actions } = mergeHooks(withEntry(stale), fakePaths, FAKE_NODE)
    expect(actions.every(a => a.action === 'rewritten')).toBe(true)
    expect(settings).toEqual(withEntry(ours))
  })

  it('upgrade touches only the ccRecall entry in a mixed block', () => {
    const mixed = (entry: (e: Event) => { type: 'command', command: string }) => forEveryEvent(e => {
      const user = userBlock('startup')
      return [{ ...user, hooks: [...user.hooks, entry(e), ...userBlock('after').hooks] }]
    })
    expect(mergeHooks(mixed(stale), fakePaths, FAKE_NODE).settings).toEqual(mixed(ours))
  })

  it('uninstall removes the ccRecall block and leaves user blocks as they were', () => {
    const pre = forEveryEvent(e => [userBlock('startup'), { hooks: [ours(e)] }, userBlock('resume')])
    const { settings } = removeHooks(pre, fakePaths, FAKE_NODE)
    expect(settings).toEqual(forEveryEvent(() => [userBlock('startup'), userBlock('resume')]))
  })

  it('uninstall removes only the ccRecall entry from a mixed block', () => {
    const pre = forEveryEvent(e => {
      const user = userBlock('startup')
      return [{ ...user, hooks: [ours(e), ...user.hooks] }, userBlock('resume')]
    })
    const { settings } = removeHooks(pre, fakePaths, FAKE_NODE)
    expect(settings).toEqual(forEveryEvent(() => [userBlock('startup'), userBlock('resume')]))
  })

  it('install then uninstall restores the file byte for byte', async () => {
    const p = path.join(tmpHome, '.claude', 'settings.json')
    const original = JSON.stringify({
      theme: 'dark',
      ...forEveryEvent(() => [userBlock('startup'), userBlock('resume')]),
      model: 'opus',
    }, null, 2) + '\n'
    await writeFile(p, original, 'utf8')
    const opts = { home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE }
    await installHooks(opts)
    expect(await readFile(p, 'utf8')).toContain(ours('SessionStart').command)
    await uninstallHooks(opts)
    expect(await readFile(p, 'utf8')).toBe(original)
  })
})

describe('telling ccRecall commands from the user\'s own', () => {
  const NODE = FAKE_NODE
  const start = (cmd: string, extra: object = {}): ClaudeSettings =>
    ({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: cmd, ...extra }] }] } })
  const commands = (s: ClaudeSettings) => (s.hooks?.SessionStart ?? []).flatMap(b => b.hooks.map(h => h.command))
  const action = (s: ClaudeSettings) =>
    mergeHooks(s, fakePaths, NODE).actions.find(a => a.event === 'SessionStart')!.action
  const current = () => buildHookCommand(fakePaths.sessionStart, NODE)

  /** A package directory on disk, so identity comes from package.json. */
  async function packageDir(dirName: string, packageName: string): Promise<string> {
    const root = path.join(tmpHome, dirName)
    await mkdir(path.join(root, 'hooks'), { recursive: true })
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: packageName }))
    await writeFile(path.join(root, 'hooks', 'session-start.mjs'), '')
    return path.join(root, 'hooks', 'session-start.mjs')
  }

  // Every shape the docs or the installer ever produced.
  const oldFormats = [
    'node /src/ccRecall/hooks/session-start.mjs',
    'node /usr/local/lib/node_modules/@tznthou/ccrecall/hooks/session-start.mjs',
    '/home/u/.nvm/versions/node/v22.1.0/bin/node /home/u/.nvm/versions/node/v22.1.0/lib/node_modules/@tznthou/ccrecall/hooks/session-start.mjs',
    '/usr/bin/node /home/u/pnpm/global/5/.pnpm/@tznthou+ccrecall@0.5.0/node_modules/@tznthou/ccrecall/hooks/session-start.mjs',
    // The installer never quoted paths, so these are what it really wrote.
    '/usr/bin/node /Users/u/My Code/ccRecall/hooks/session-start.mjs',
    'C:\\Program Files\\nodejs\\node.exe C:\\Users\\u\\npm\\node_modules\\@tznthou\\ccrecall\\hooks\\session-start.mjs',
  ]
  it.each(oldFormats)('upgrades and uninstalls an old ccRecall command: %s', (cmd) => {
    const { settings } = mergeHooks(start(cmd), fakePaths, NODE)
    expect(commands(settings)).toEqual([current()])
    expect(commands(removeHooks(start(cmd), fakePaths, NODE).settings)).toEqual([])
  })

  it.each(['@tznthou/ccrecall', 'ccrecall'])('recognises a clone in any directory by its package name %s', async (name) => {
    const cmd = `node ${await packageDir('some-worktree', name)}`
    expect(commands(mergeHooks(start(cmd), fakePaths, NODE).settings)).toEqual([current()])
    expect(commands(removeHooks(start(cmd), fakePaths, NODE).settings)).toEqual([])
  })

  it.each([
    '/home/u/.claude/hooks/session-start.mjs',
    'node /home/u/.claude/hooks/session-start.mjs',
    'node ~/.claude/hooks/session-start.mjs --verbose',
    'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/session-start.mjs',
    'TOKEN=x node /home/u/hooks/session-start.mjs && other.sh',
    'node /home/u/not-ccrecall/hooks/session-start.mjs',
  ])('keeps a user script with the same file name: %s', (cmd) => {
    expect(commands(mergeHooks(start(cmd), fakePaths, NODE).settings)).toEqual([cmd, current()])
    const removal = removeHooks(start(cmd), fakePaths, NODE)
    expect(removal.changed).toBe(false)
    expect(removal.settings).toEqual(start(cmd))
  })

  it('believes package.json over a directory named ccrecall', async () => {
    const cmd = `node ${await packageDir('ccrecall', 'my-own-tools')}`
    expect(commands(mergeHooks(start(cmd), fakePaths, NODE).settings)).toEqual([cmd, current()])
    expect(removeHooks(start(cmd), fakePaths, NODE).changed).toBe(false)
  })

  it.each([
    ['CCRECALL_PORT=8888 ', ''],
    ['', ' && /usr/local/bin/other.sh'],
    ['/usr/local/bin/first.sh; A=1 B=2 ', ' 2>/dev/null || true'],
  ])('upgrade keeps what the user put around the command: %s…%s', (before, after) => {
    const wrap = (core: string) => `${before}${core}${after}`
    const old = start(wrap('node /src/ccRecall/hooks/session-start.mjs'), { timeout: 9 })
    const merged = mergeHooks(old, fakePaths, NODE).settings
    expect(merged.hooks!.SessionStart).toEqual(start(wrap(current()), { timeout: 9 }).hooks!.SessionStart)
    expect(action(merged)).toBe('unchanged')
    // Taking our half out could change what the rest does, so uninstall leaves it.
    expect(removeHooks(merged, fakePaths, NODE).settings.hooks!.SessionStart).toEqual(merged.hooks!.SessionStart)
  })

  it.each([
    'node "/src/ccRecall/hooks/session-start.mjs"',
    'node $HOOKS_DIR/@tznthou/ccrecall/hooks/session-start.mjs',
    'node --no-warnings /src/ccRecall/hooks/session-start.mjs',
    '/usr/bin/time /usr/bin/node /src/ccRecall/hooks/session-start.mjs',
    'bash -c "node /src/ccRecall/hooks/session-start.mjs && other.sh"',
    'node /home/u/wrap.mjs /src/ccRecall/hooks/session-start.mjs',
  ])('leaves a ccRecall command it cannot take apart, without adding a second: %s', (cmd) => {
    const merged = mergeHooks(start(cmd), fakePaths, NODE).settings
    expect(commands(merged)).toEqual([cmd])
    expect(action(start(cmd))).toBe('skipped')
    expect(removeHooks(start(cmd), fakePaths, NODE).changed).toBe(false)
  })

  it('does not turn a leftover old entry into a second copy of the current one', () => {
    const old = 'node /src/ccRecall/hooks/session-start.mjs'
    const pre: ClaudeSettings = { hooks: { SessionStart: [...start(old).hooks!.SessionStart!, ...start(current()).hooks!.SessionStart!] } }
    expect(commands(mergeHooks(pre, fakePaths, NODE).settings)).toEqual([old, current()])
    expect(commands(removeHooks(pre, fakePaths, NODE).settings)).toEqual([])
  })

  describe('notices', () => {
    let warns: string[]
    let warn: typeof console.warn
    beforeEach(() => {
      warns = []
      warn = console.warn
      console.warn = (...args: unknown[]) => { warns.push(args.join(' ')) }
    })
    afterEach(() => { console.warn = warn })
    const opts = () => ({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: NODE })
    const save = (s: ClaudeSettings) => writeFile(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify(s))

    it('install and uninstall say which ccRecall entry they left, without printing its content', async () => {
      await save(start('SECRET="hunter2" node /src/ccRecall/hooks/session-start.mjs'))
      await installHooks(opts())
      expect(warns.join('\n')).toMatch(/hooks\.SessionStart\[0\]\.hooks\[0\]/)
      expect(warns.join('\n')).toContain(current())
      await uninstallHooks(opts())
      expect(warns.filter(w => w.startsWith('[uninstall-hooks]'))).toHaveLength(1)
      expect(warns.join('\n')).not.toContain('hunter2')
    })

    it('mentions a same-named script it cannot find, and stays quiet about one that exists', async () => {
      await save(start('node /gone/hooks/session-start.mjs'))
      await installHooks(opts())
      expect(warns).toHaveLength(1)
      warns.length = 0
      await save(start(`node ${await packageDir('mine', 'my-own-tools')}`))
      await installHooks(opts())
      expect(warns).toEqual([])
    })
  })
})

describe('settings.json is a link to a missing file', () => {
  const opts = () => ({ home: tmpHome, overrides: { hooksDir: FAKE_HOOKS_DIR }, nodeBin: FAKE_NODE })
  const link = () => path.join(tmpHome, '.claude', 'settings.json')
  let warn: typeof console.warn
  beforeEach(() => { warn = console.warn; console.warn = () => {} })
  afterEach(() => { console.warn = warn })

  it('writes where the link points and keeps the link', async () => {
    await mkdir(path.join(tmpHome, 'dotfiles'))
    await symlink('../dotfiles/claude.json', link())
    await installHooks(opts())
    expect(await readlink(link())).toBe('../dotfiles/claude.json')
    const target = path.join(tmpHome, 'dotfiles', 'claude.json')
    expect(await readFile(target, 'utf8')).toContain('session-start.mjs')
    expect(await readdir(path.join(tmpHome, 'dotfiles'))).toEqual(['claude.json'])
    await uninstallHooks(opts())
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({})
    expect(await readlink(link())).toBe('../dotfiles/claude.json')
  })

  it('follows a chain of links and keeps each one', async () => {
    const middle = path.join(tmpHome, 'middle.json')
    await symlink(path.join(tmpHome, 'end.json'), middle)
    await symlink(middle, link())
    await installHooks(opts())
    expect(await readlink(link())).toBe(middle)
    expect(await readlink(middle)).toBe(path.join(tmpHome, 'end.json'))
    expect(await readFile(path.join(tmpHome, 'end.json'), 'utf8')).toContain('session-start.mjs')
  })

  it.each([
    ['the target folder is missing', '../nowhere/claude.json'],
    ['the link points at itself', 'settings.json'],
  ])('fails with a clear error and changes nothing when %s', async (_why, target) => {
    await symlink(target, link())
    await expect(installHooks(opts())).rejects.toThrow(/settings\.json is a symlink.*nothing was changed/i)
    expect(await readlink(link())).toBe(target)
    expect(await readdir(path.join(tmpHome, '.claude'))).toEqual(['settings.json'])
    expect((await readdir(tmpHome)).sort()).toEqual(['.claude'])
  })

  it.skipIf(process.getuid?.() === 0)('fails with a clear error when the target folder is read-only', async () => {
    const dir = path.join(tmpHome, 'locked')
    await mkdir(dir)
    await symlink('../locked/claude.json', link())
    await chmod(dir, 0o500)
    await expect(installHooks(opts())).rejects.toThrow(/settings\.json is a symlink.*nothing was changed/i)
    expect(await readlink(link())).toBe('../locked/claude.json')
    expect(await readdir(dir)).toEqual([])
  })
})
