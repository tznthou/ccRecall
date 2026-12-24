// SPDX-License-Identifier: Apache-2.0
import path from 'node:path'
import os from 'node:os'
import { readFileSync, writeFileSync, copyFileSync, lstatSync, readlinkSync, realpathSync, statSync, renameSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Claude Code hooks installer for ccRecall.
 *
 * Mirrors the install-daemon / uninstall-daemon pattern: a single CLI
 * subcommand writes SessionStart + SessionEnd entries into the user's
 * `~/.claude/settings.json` instead of making them hand-edit JSON.
 *
 * Design decisions (see .claude/pi-plans/fix-dogfood-issues-0-1-3.md):
 * - HOOKS_DIR resolution uses `import.meta.url` only, so npm/pnpm/yarn/npx
 *   global installs all work without asking the package manager for a path.
 * - Merge is idempotent: re-running install is a no-op; stale entries whose
 *   script belongs to ccRecall (but path changed, e.g. after nvm switch) get
 *   rewritten in place rather than appended.
 * - A matching file name proves nothing: users have a session-start.mjs too.
 *   See `scriptOwner` for what counts as ours.
 * - Uninstall removes only entries that are nothing but a ccRecall command. One
 *   the user added to is left alone and reported, never silently dropped.
 * - Atomic write: read+parse → backup → temp file → rename. An mtime recheck
 *   right before rename catches concurrent edits.
 */

const HOOK_FILENAMES = {
  SessionStart: 'session-start.mjs',
  SessionEnd: 'session-end.mjs',
  UserPromptSubmit: 'user-prompt-submit.mjs',
} as const

type HookEvent = keyof typeof HOOK_FILENAMES
const HOOK_EVENTS: HookEvent[] = ['SessionStart', 'SessionEnd', 'UserPromptSubmit']

/** Single place mapping an event to its script. A switch rather than a lookup so
 *  adding an event to HOOK_FILENAMES without wiring a path fails to compile. */
function scriptPathFor(event: HookEvent, paths: HookPaths): string {
  switch (event) {
    case 'SessionStart': return paths.sessionStart
    case 'SessionEnd': return paths.sessionEnd
    case 'UserPromptSubmit': return paths.userPromptSubmit
  }
}

export interface HookCommand {
  type: 'command'
  command: string
  [key: string]: unknown
}

/** Users set fields we don't manage (`matcher`, `timeout`, whatever Claude Code
 *  adds next). Copy blocks and entries whole; never rebuild them field by field. */
export interface HookBlock {
  hooks: HookCommand[]
  [key: string]: unknown
}

export interface ClaudeSettings {
  hooks?: Partial<Record<HookEvent, HookBlock[]>> & Record<string, HookBlock[] | undefined>
  [key: string]: unknown
}

export interface HookPaths {
  sessionStart: string
  sessionEnd: string
  userPromptSubmit: string
  hooksDir: string
}

export interface HookPathOverrides {
  hooksDir?: string
  nodeBin?: string
}

/** Resolve absolute paths for the two hook scripts. Uses `import.meta.url` as
 *  the ground truth — the CLI and the bundled hooks ship together in the same
 *  package tree, so computing the hooks dir relative to the compiled CLI file
 *  works the same across npm global, pnpm global, yarn global, npx, and
 *  running `node dist/index.js` out of a cloned repo. */
export function resolveHookPaths(overrides: HookPathOverrides = {}): HookPaths {
  const hooksDir = overrides.hooksDir ?? defaultHooksDir()
  return {
    hooksDir,
    sessionStart: path.join(hooksDir, HOOK_FILENAMES.SessionStart),
    sessionEnd: path.join(hooksDir, HOOK_FILENAMES.SessionEnd),
    userPromptSubmit: path.join(hooksDir, HOOK_FILENAMES.UserPromptSubmit),
  }
}

function defaultHooksDir(): string {
  // When compiled: dist/cli/hooks-installer.js → ../../hooks
  // When run via tsx from source: src/cli/hooks-installer.ts → ../../hooks
  // Both layouts put the hooks dir at the same relative position, which is
  // why the URL-relative form is safe across dev and published installs.
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', '..', 'hooks')
}

/** Build the command string we write into settings.json. Uses process.execPath
 *  rather than bare `node` so Claude Code's hook runner can't pick up a
 *  different node via PATH — same reasoning as daemon.ts using `nodeBin`. */
export function buildHookCommand(scriptPath: string, nodeBin: string = process.execPath): string {
  return `${nodeBin} ${scriptPath}`
}

export function resolveSettingsPath(home: string = os.homedir()): string {
  return path.join(home, '.claude', 'settings.json')
}

export interface ReadSettingsResult {
  raw: string | null
  settings: ClaudeSettings
  mtimeMs: number | null
  indent: string
  followedSymlink: boolean
  /** Where to write: settingsPath itself, or the file it links to. */
  writePath: string
}

/** The file a settings.json link ends at, which need not exist yet. Throws when
 *  that file could not be created either. */
function resolveMissingLinkTarget(settingsPath: string): string {
  let current = settingsPath
  try {
    // 40 is the kernel's own limit on Linux; it only has to stop a loop.
    for (let hops = 0; hops < 40; hops++) {
      // Resolve the folder first: a relative link counts from its real location.
      current = path.join(realpathSync(path.dirname(current)), path.basename(current))
      if (!lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return current
      current = path.resolve(path.dirname(current), readlinkSync(current))
    }
    throw new Error('too many links')
  } catch (err) {
    throw linkTargetError(current, err)
  }
}

function linkTargetError(target: string, err: unknown): Error {
  return new Error(
    `~/.claude/settings.json is a symlink to ${target}, which does not exist and cannot be created — nothing was changed. Create the missing folder or fix the link, then retry (original error: ${(err as Error).message})`,
    { cause: err },
  )
}

/** Read settings.json without touching the filesystem if it's missing. Throws
 *  on invalid JSON (never silently overwrites a broken-but-present config) and
 *  validates the shape of known hook event keys — a string where we expect an
 *  array means merging would corrupt the user's config. */
export function readSettings(settingsPath: string): ReadSettingsResult {
  const followedSymlink = lstatSync(settingsPath, { throwIfNoEntry: false })?.isSymbolicLink() ?? false

  let raw: string | null = null
  let mtimeMs: number | null = null
  if (existsSync(settingsPath)) {
    raw = readFileSync(settingsPath, 'utf8')
    mtimeMs = statSync(settingsPath).mtimeMs
  }

  if (raw === null) {
    return {
      raw: null,
      settings: {},
      mtimeMs: null,
      indent: '  ',
      followedSymlink,
      writePath: followedSymlink ? resolveMissingLinkTarget(settingsPath) : settingsPath,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(
      `~/.claude/settings.json is not valid JSON — refusing to overwrite. Fix it first (original error: ${(err as Error).message})`,
      { cause: err },
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('~/.claude/settings.json must be a JSON object at the top level')
  }
  const settings = parsed as ClaudeSettings

  if (settings.hooks !== undefined) {
    if (typeof settings.hooks !== 'object' || Array.isArray(settings.hooks) || settings.hooks === null) {
      throw new Error('settings.json "hooks" must be an object keyed by event name')
    }
    for (const event of HOOK_EVENTS) {
      const blocks = settings.hooks[event]
      if (blocks !== undefined && !Array.isArray(blocks)) {
        throw new Error(`settings.json hooks.${event} must be an array (got ${typeof blocks})`)
      }
    }
  }

  return {
    raw,
    settings,
    mtimeMs,
    indent: detectIndent(raw),
    followedSymlink,
    writePath: followedSymlink ? realpathSync(settingsPath) : settingsPath,
  }
}

/** Detect the indent string from the first nested line of an existing JSON
 *  file. Falls back to two spaces for empty or flat files. */
export function detectIndent(raw: string): string {
  const match = raw.match(/^(\s+)"/m)
  if (match && match[1].length > 0) return match[1]
  return '  '
}

export interface MergeResult {
  settings: ClaudeSettings
  changed: boolean
  actions: Array<{ event: HookEvent; action: 'added' | 'rewritten' | 'unchanged' | 'skipped' }>
}

/** Apply our SessionStart + SessionEnd entries to the settings object.
 *  - exact command match anywhere under the event → unchanged
 *  - a ccRecall command from an older install → rewrite in place, keeping
 *    whatever the user put around it
 *  - a ccRecall command we can't take apart → skipped; adding ours next to it
 *    would run the hook twice
 *  - otherwise → append a new HookBlock with just our entry
 *  Entries that aren't ccRecall's are never touched. */
export function mergeHooks(settings: ClaudeSettings, paths: HookPaths, nodeBin?: string): MergeResult {
  const next: ClaudeSettings = { ...settings, hooks: { ...(settings.hooks ?? {}) } }
  const actions: MergeResult['actions'] = []
  let changed = false

  for (const event of HOOK_EVENTS) {
    const scriptPath = scriptPathFor(event, paths)
    const expectedCommand = buildHookCommand(scriptPath, nodeBin)
    const blocks = (next.hooks![event] ?? []).map((b) => ({ ...b, hooks: [...b.hooks] }))

    const ours = blocks.flatMap((block) => block.hooks.flatMap((entry, i) => {
      const parsed = parseEntry(entry, scriptPath, expectedCommand)
      return parsed.owner === 'ccrecall' ? [{ block, i, entry, upgraded: parsed.upgraded }] : []
    }))
    const stale = ours.find((o) => o.upgraded !== null)

    let action: MergeResult['actions'][number]['action']
    if (ours.some((o) => o.upgraded === o.entry.command)) {
      action = 'unchanged'
    } else if (stale) {
      stale.block.hooks[stale.i] = { ...stale.entry, command: stale.upgraded! }
      action = 'rewritten'
    } else if (ours.length > 0) {
      action = 'skipped'
    } else {
      blocks.push({ hooks: [{ type: 'command', command: expectedCommand }] })
      action = 'added'
    }

    if (action === 'rewritten' || action === 'added') changed = true
    next.hooks![event] = blocks
    actions.push({ event, action })
  }

  return { settings: next, changed, actions }
}

/** - `ccrecall`: runs our script
 *  - `unsure`: same file name, but nothing shows whose it is
 *  - `user`: somebody else's */
type Owner = 'ccrecall' | 'unsure' | 'user'

interface ParsedEntry {
  owner: Owner
  /** The command with our part brought up to date and everything else as it was;
   *  null when our part can't be told apart safely. */
  upgraded: string | null
  /** The command is only ours, so removing it loses nothing of the user's. */
  pure: boolean
}

// Our own package under its current name, and the one it had before publishing.
const PACKAGE_NAMES = ['@tznthou/ccrecall', 'ccrecall']

/** Decide whose script a path is. The settings schema has no metadata slot, so
 *  the evidence is, in order: it is the script we'd install; it sits in our npm
 *  package; the package.json next to its hooks dir; and, for a file that is gone
 *  or a path we can't resolve, a `ccrecall/hooks` folder (npm and git clone both
 *  name it that). */
function scriptOwner(script: string, scriptPath: string): Owner {
  if (script === scriptPath) return 'ccrecall'
  if (/[/\\]@tznthou[/\\]ccrecall[/\\]hooks[/\\][^/\\]+$/.test(script)) return 'ccrecall'
  const resolved = script.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, () => os.homedir())
  if (path.isAbsolute(resolved) && existsSync(resolved)) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(path.dirname(resolved), '..', 'package.json'), 'utf8')) as { name?: string } | null
      return PACKAGE_NAMES.includes(pkg?.name ?? '') ? 'ccrecall' : 'user'
    } catch {
      return 'user'
    }
  }
  return /[/\\]ccrecall[/\\]hooks[/\\][^/\\]+$/i.test(script) ? 'ccrecall' : 'unsure'
}

/** Work out whether a hook entry is ours and which part of it. Every command
 *  ccRecall installed or documented is `<node> <script>`, never quoted, with
 *  node either bare or absolute. */
function parseEntry(entry: HookCommand, scriptPath: string, expectedCommand: string): ParsedEntry {
  const notOurs = { owner: 'user', upgraded: null, pure: false } as const
  if (entry?.type !== 'command' || typeof entry.command !== 'string') return notOurs
  const command = entry.command
  if (command === expectedCommand) return { owner: 'ccrecall', upgraded: command, pure: true }

  const file = escapeRegex(path.basename(scriptPath))
  const plain = matchPlainCommand(command, file)
  if (plain !== null) {
    const owner = scriptOwner(plain, scriptPath)
    return owner === 'ccrecall' ? { owner, upgraded: expectedCommand, pure: true } : { ...notOurs, owner }
  }

  // Anything else that names the script. For each mention, take the path from
  // the last place one can start; failing that, all the text before it.
  const owners = [...command.matchAll(new RegExp(`[/\\\\]${file}(?=$|[\\s"'\`;&|<>)])`, 'g'))].map((m) => {
    const upTo = command.slice(0, m.index + m[0].length)
    const start = [...upTo.matchAll(/(?<=^|[\s"'=(])(?:[/~]|\$HOME\/|\$\{HOME\}\/|[A-Za-z]:\\)/g)].at(-1)
    return scriptOwner(upTo.slice(start?.index ?? 0), scriptPath)
  })
  if (owners.length === 0) return notOurs
  if (!owners.includes('ccrecall')) return { ...notOurs, owner: owners.includes('unsure') ? 'unsure' : 'user' }
  return {
    owner: 'ccrecall',
    upgraded: owners.length === 1 ? upgradeInPlace(command, file, expectedCommand) : null,
    pure: false,
  }
}

/** The script path if the command is `<node> <script>` and nothing else. Paths
 *  may contain spaces, because the installer has always written them unquoted. */
function matchPlainCommand(command: string, file: string): string | null {
  const root = '(?:/|[A-Za-z]:\\\\)'
  const m = command.trim().match(new RegExp(`^(${root}(?:.*[/\\\\])?)?node(?:\\.exe)?\\s+(${root}.*[/\\\\]${file})$`))
  if (!m) return null
  const [, nodeDir = '', script] = m
  // Shell syntax, or a space followed by what looks like another argument,
  // means there is more here than our two paths.
  const more = /["'`$;&|<>*?(){}#=\n]|\s(?:[-/\\]|[A-Za-z]:\\)|\.\w+\s/
  return more.test(nodeDir) || more.test(script) ? null : script
}

/** Replace just `<node> <script>` inside a longer command. Only for commands
 *  without quoting, expansion or comments, where splitting on operators is
 *  exact, and only where ours is a command of its own (`VAR=x` may precede it). */
function upgradeInPlace(command: string, file: string, expectedCommand: string): string | null {
  if (/["'`\\$(){}<#*?~\n]/.test(command)) return null
  const re = new RegExp(`((?:^|[;&|])\\s*(?:[A-Za-z_]\\w*=[^\\s;&|]*\\s+)*)(?:/[^\\s;&|]*/)?node\\s+/[^\\s;&|]*/${file}(?=$|[\\s;&|>])`)
  return re.test(command) ? command.replace(re, (_, before: string) => before + expectedCommand) : null
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Say which entries were left as they are and need the user's eye. Gives the
 *  position, not the command: that is the user's text and may hold a secret. */
function reportLeftEntries(label: 'install-hooks' | 'uninstall-hooks', settings: ClaudeSettings, paths: HookPaths, nodeBin?: string): void {
  for (const event of HOOK_EVENTS) {
    const scriptPath = scriptPathFor(event, paths)
    const expectedCommand = buildHookCommand(scriptPath, nodeBin)
    settings.hooks?.[event]?.forEach((block, b) => block.hooks.forEach((entry, h) => {
      const { owner, upgraded } = parseEntry(entry, scriptPath, expectedCommand)
      const where = `[${label}] left hooks.${event}[${b}].hooks[${h}] in settings.json as it is:`
      if (owner === 'unsure') {
        console.warn(`${where} it names a ${path.basename(scriptPath)} that could not be identified as ccRecall's. If it is an old ccRecall hook, remove it by hand.`)
      } else if (owner === 'ccrecall' && label === 'uninstall-hooks') {
        console.warn(`${where} it runs a ccRecall hook, but with something added or in a form that can't be taken apart safely. Remove the ccRecall part by hand.`)
      } else if (owner === 'ccrecall' && upgraded !== entry.command) {
        console.warn(`${where} it runs a ccRecall hook that is outdated or written in a way that can't be updated safely. The current command is: ${expectedCommand}`)
      }
    }))
  }
}

export interface UninstallResult {
  settings: ClaudeSettings
  changed: boolean
  removed: Array<{ event: HookEvent; command: string }>
}

/** Removes entries that are a ccRecall command and nothing else, from this build
 *  or an older install. Anything the user added to, or that we can't prove is
 *  ours, stays: we'd rather leave an entry than nuke somebody's config. */
export function removeHooks(settings: ClaudeSettings, paths: HookPaths, nodeBin?: string): UninstallResult {
  const next: ClaudeSettings = { ...settings, hooks: { ...(settings.hooks ?? {}) } }
  const removed: UninstallResult['removed'] = []
  let changed = false

  for (const event of HOOK_EVENTS) {
    const scriptPath = scriptPathFor(event, paths)
    const expectedCommand = buildHookCommand(scriptPath, nodeBin)
    const blocks = next.hooks![event]
    if (!blocks) continue

    const nextBlocks: HookBlock[] = []
    for (const block of blocks) {
      const remainingHooks = block.hooks.filter((entry) => {
        if (parseEntry(entry, scriptPath, expectedCommand).pure) {
          removed.push({ event, command: entry.command })
          changed = true
          return false
        }
        return true
      })
      if (remainingHooks.length > 0) {
        nextBlocks.push({ ...block, hooks: remainingHooks })
      } else if (remainingHooks.length !== block.hooks.length) {
        // emptied by removal — drop it
      } else {
        nextBlocks.push(block)
      }
    }

    if (nextBlocks.length > 0) {
      next.hooks![event] = nextBlocks
    } else {
      delete next.hooks![event]
    }
  }

  // Collapse empty hooks container so we don't leave "hooks": {} lying around
  if (next.hooks && Object.keys(next.hooks).length === 0) {
    delete next.hooks
  }

  return { settings: next, changed, removed }
}

export interface InstallHooksOptions {
  home?: string
  overrides?: HookPathOverrides
  nodeBin?: string
  dryRun?: boolean
}

export async function installHooks(opts: InstallHooksOptions = {}): Promise<void> {
  const paths = resolveHookPaths(opts.overrides)
  const settingsPath = resolveSettingsPath(opts.home)

  const read = readSettings(settingsPath)
  if (read.followedSymlink) {
    console.warn(`[install-hooks] note: ${settingsPath} is a symlink — following it`)
  }

  const merge = mergeHooks(read.settings, paths, opts.nodeBin)
  reportLeftEntries('install-hooks', merge.settings, paths, opts.nodeBin)

  if (opts.dryRun) {
    const preview = serialize(merge.settings, read.indent)
    process.stdout.write(preview)
    if (!preview.endsWith('\n')) process.stdout.write('\n')
    return
  }

  if (!merge.changed) {
    const skipped = merge.actions.some((a) => a.action === 'skipped')
    console.log(skipped ? 'No changes — some ccRecall hooks need a manual edit, see above' : 'ccRecall hooks already installed — no changes')
    for (const a of merge.actions) console.log(`  ${a.event}: ${a.action}`)
    return
  }

  writeSettingsAtomically(merge.settings, read)
  console.log(`Hooks written to ${settingsPath}`)
  for (const a of merge.actions) console.log(`  ${a.event}: ${a.action}`)
  console.log('Restart any running Claude Code sessions to pick up the change.')
}

export interface UninstallHooksOptions {
  home?: string
  overrides?: HookPathOverrides
  nodeBin?: string
  dryRun?: boolean
}

export async function uninstallHooks(opts: UninstallHooksOptions = {}): Promise<void> {
  const paths = resolveHookPaths(opts.overrides)
  const settingsPath = resolveSettingsPath(opts.home)

  if (!existsSync(settingsPath)) {
    console.log(`${settingsPath} does not exist — nothing to uninstall`)
    return
  }

  const read = readSettings(settingsPath)
  const removal = removeHooks(read.settings, paths, opts.nodeBin)
  reportLeftEntries('uninstall-hooks', removal.settings, paths, opts.nodeBin)

  if (opts.dryRun) {
    const preview = serialize(removal.settings, read.indent)
    process.stdout.write(preview)
    if (!preview.endsWith('\n')) process.stdout.write('\n')
    return
  }

  if (!removal.changed) {
    console.log('Nothing removed — no entry is just a ccRecall hook')
    return
  }

  writeSettingsAtomically(removal.settings, read)
  console.log(`Removed ${removal.removed.length} ccRecall hook entr${removal.removed.length === 1 ? 'y' : 'ies'} from ${settingsPath}`)
  console.log('Restart any running Claude Code sessions to pick up the change.')
}

function serialize(settings: ClaudeSettings, indent: string): string {
  return JSON.stringify(settings, null, indent)
}

/** Safe overwrite: copy the original to .bak-<ts>, write a sibling temp file,
 *  recheck mtime to catch concurrent edits, then rename over the original.
 *  Rename on the same filesystem is atomic, so readers only ever see the old
 *  or new file — never a truncated one. */
function writeSettingsAtomically(settings: ClaudeSettings, read: ReadSettingsResult): void {
  const content = serialize(settings, read.indent) + '\n'

  const realPath = read.writePath

  if (read.raw !== null) {
    // ISO-8601 with `:` and `.` swapped for `-` so the filename is Windows-safe
    // and still sorts chronologically. Keep millisecond precision to avoid two
    // back-to-back install-hooks runs colliding on the same backup name and
    // silently destroying the only copy of the user's original settings.json.
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace(/Z$/, '')
    const bak = `${realPath}.bak-${ts}`
    copyFileSync(realPath, bak)
  }

  const tmp = `${realPath}.tmp-${process.pid}-${Date.now()}`
  // settings.json can contain tokens/hook paths — restrict tmp to owner-only
  // (0o600) so the brief window between write and rename isn't world-readable.
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  } catch (err) {
    if (read.raw === null && read.followedSymlink) throw linkTargetError(realPath, err)
    throw err
  }

  if (read.mtimeMs !== null) {
    // Concurrent-edit guard: compare mtime right before rename. An atomic file
    // was swapped under us if these don't match — bail out rather than clobber.
    const current = statSync(realPath).mtimeMs
    if (current !== read.mtimeMs) {
      throw new Error(
        `~/.claude/settings.json was modified between read and write — retry install-hooks. (${read.mtimeMs} → ${current})`,
      )
    }
  }

  renameSync(tmp, realPath)
}
