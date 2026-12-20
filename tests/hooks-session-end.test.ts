// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import {
  copyFileSync, symlinkSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync, chmodSync,
} from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../hooks/session-end.mjs',
)

type Received = { path: string | undefined; method: string | undefined; body: string }

function startMockServer(
  status = 200,
  respBody: unknown = { ok: true, sessionId: 'mock' },
): Promise<{ server: http.Server; port: number; received: Received[] }> {
  return new Promise((resolve) => {
    const received: Received[] = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => { body += c.toString() })
      req.on('end', () => {
        received.push({ path: req.url, method: req.method, body })
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(respBody))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      resolve({ server, port, received })
    })
  })
}

const UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const ORCA = { CLAUDE_CODE_ENTRYPOINT: 'orca' }
let home: string
let stub: string
let marker: string
let log: string

// Keep every ancestor alive and forward cancellation down to the actual hook.
// A copied Node binary works on macOS where a renamed /bin/sh can be killed.
let provider: string
const LAUNCH = `
  const child = require('node:child_process').spawn(process.argv[1], process.argv.slice(2), { stdio: 'inherit' })
  process.once('SIGTERM', () => child.kill())
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    else process.exitCode = code
  })
`

type Chain = { nested?: boolean; shells?: number; otherParent?: boolean }

function hookCommand({ nested, shells = 0, otherParent }: Chain) {
  const launcher = [process.execPath, '-e', LAUNCH]
  const command = [process.execPath, SCRIPT_PATH]
  // Explicit exit keeps the shell from replacing itself with the next command.
  const shellArgs = ['-c', '"$@"; exit $?', '_']
  for (let i = 0; i < shells; i++) command.unshift('/bin/sh', ...shellArgs)
  command.unshift(...launcher)
  if (nested) command.unshift(...launcher, '/bin/bash', ...shellArgs)
  return [otherParent ? process.execPath : provider, '-e', LAUNCH, ...command]
}

function runHook(
  port: number,
  stdinData: string,
  overrides: NodeJS.ProcessEnv = {},
  chain: Chain = {},
  onSpawn?: (proc: ChildProcess) => void,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
      if (key.startsWith('ORCA_') || key === 'CLAUDE_CODE_ENTRYPOINT' || key === 'CCRECALL_HOOK_EXTRACT') {
        delete env[key]
      }
    }
    const [binary, ...args] = overrides.CLAUDE_CODE_ENTRYPOINT === 'orca'
      ? hookCommand(chain)
      : [process.execPath, SCRIPT_PATH]
    const proc = spawn(binary, args, {
      env: { ...env, ...overrides, HOME: home, CCRECALL_PORT: String(port), CCRECALL_HOOK_EXTRACT_SCRIPT: stub },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (c: Buffer) => { stdout += c.toString() })
    proc.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
    proc.on('close', (code) => resolve({ code, stdout, stderr }))
    proc.on('error', reject)
    onSpawn?.(proc)
    proc.stdin.write(stdinData)
    proc.stdin.end()
  })
}

describe('hooks/session-end.mjs', () => {
  let server: http.Server
  let port: number
  let received: Received[]

  beforeAll(() => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ccrecall provider-'))
    provider = path.join(dir, 'orca-provider-exec')
    copyFileSync(process.execPath, provider)
    // Keep macOS first-launch verification outside the 1.5s hook timing test.
    execFileSync(provider, ['--version'], { env: { HOME: dir } })
  })

  afterAll(() => rmSync(path.dirname(provider), { recursive: true, force: true }))

  beforeEach(async () => {
    home = mkdtempSync(path.join(os.tmpdir(), "ccrecall hook ' $-"))
    stub = path.join(home, "stub ' $script")
    marker = path.join(home, 'marker')
    log = path.join(home, '.ccrecall', 'hook-extract.log')
    writeFileSync(stub, `#!/bin/sh
echo stdout
echo stderr >&2
printf '%s\\n' "$@" > "$HOME/args"
env | grep -E '^(ORCA_|CLAUDE_CODE_ENTRYPOINT=|CCRECALL_HOOK_EXTRACT=)' > "$HOME/filtered"
echo "$$" > "$HOME/pid"
ps -o pgid= -p "$$" > "$HOME/pgid"
touch "$HOME/marker"
`, { mode: 0o700 })
    const ctx = await startMockServer()
    server = ctx.server
    port = ctx.port
    received = ctx.received
  })

  afterEach(() => {
    if (server.listening) server.close()
    rmSync(home, { recursive: true, force: true })
  })

  function expectPost(sessionId: string) {
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ path: '/session/end', method: 'POST' })
    expect(JSON.parse(received[0].body)).toEqual({ sessionId, wait: false })
  }

  function expectSkipLog(id: string, reason: string) {
    const content = readFileSync(log, 'utf8')
    const ts = content.split(' ')[0]
    expect(new Date(ts).toISOString()).toBe(ts)
    expect(content).toBe(`${ts} ${id} ${reason}\n`)
    expect(statSync(log).mode & 0o777).toBe(0o600)
  }

  it.each([1, 2])('dispatches Orca chat with %i shell wrappers', async (shells) => {
    await runHook(port, JSON.stringify({ session_id: UUID }), ORCA, { shells })
    expectPost(UUID)
    await expect.poll(() => existsSync(marker), { timeout: 3000 }).toBe(true)
  })

  it.each([
    ['nested', { nested: true }],
    ['nested with shell wrapper', { nested: true, shells: 1 }],
    ['other parent', { otherParent: true }],
    ['three shell wrappers', { shells: 3 }],
  ] as const)('rejects a non-provider parent but POSTs for %s', async (_, chain) => {
    const { stderr } = await runHook(port, JSON.stringify({ session_id: UUID }), ORCA, chain)
    expectPost(UUID)
    expect(stderr).toContain('skip extraction (parent is not orca-provider-exec)')
    expectSkipLog(UUID, 'parent')
    expect(existsSync(marker)).toBe(false)
  })

  it('appends Orca skips without recording invalid input or other fields', async () => {
    mkdirSync(path.dirname(log))
    writeFileSync(log, 'previous\n')
    chmodSync(log, 0o644)
    await runHook(port, JSON.stringify({ session_id: 'private\nforged', reason: 'private' }), ORCA)
    expect(readFileSync(log, 'utf8')).toMatch(/^previous\n[\dT:Z.-]+ invalid invalid-uuid\n$/)
    expect(statSync(log).mode & 0o777).toBe(0o600)
  })

  it('does not follow a skip log symlink and still POSTs', async () => {
    mkdirSync(path.dirname(log))
    symlinkSync(stub, log)
    const original = readFileSync(stub, 'utf8')
    await runHook(port, JSON.stringify({ session_id: UUID }), { ...ORCA, CCRECALL_HOOK_EXTRACT: 'off' })
    expectPost(UUID)
    expect(readFileSync(stub, 'utf8')).toBe(original)
    expect(statSync(stub).mode & 0o777).toBe(0o700)
  })

  it('double-forks Orca chat with clean env and appends both streams to a private log', async () => {
    mkdirSync(path.dirname(log))
    writeFileSync(log, 'previous\n')
    chmodSync(log, 0o644)
    await runHook(port, JSON.stringify({ session_id: UUID }), {
      ...ORCA, ORCA_TEST: '1', ORCA_SECOND: '', CCRECALL_HOOK_EXTRACT: 'on',
    })
    expectPost(UUID)
    await expect.poll(() => existsSync(marker), { timeout: 3000 }).toBe(true)
    const read = (name: string) => readFileSync(path.join(home, name), 'utf8').trim()
    expect(read('args')).toBe(`--hook\n${UUID}`)
    expect(read('filtered')).toBe('CCRECALL_HOOK_EXTRACT=off')
    // A single detached spawn would make the job itself the process group leader.
    expect(Number(read('pgid'))).toBeGreaterThan(0)
    expect(read('pgid')).not.toBe(read('pid'))
    expect(readFileSync(log, 'utf8')).toBe('previous\nstdout\nstderr\n')
    expect(statSync(log).mode & 0o777).toBe(0o600)
    expect(statSync(path.dirname(log)).mode & 0o777).toBe(0o700)
  })

  it('hands off before POST so the job survives cancellation during the request', async () => {
    server.removeAllListeners('request')
    writeFileSync(stub, '#!/bin/sh\nsleep 0.25\ntouch "$HOME/marker"\n')
    const { code } = await runHook(port, JSON.stringify({ session_id: UUID }), ORCA, {}, (proc) => {
      server.once('request', () => proc.kill('SIGTERM'))
    })
    expect(code).toBeNull()
    await expect.poll(() => existsSync(marker), { timeout: 3000 }).toBe(true)
  })

  it('exits within 1.5s while a five-second job survives', async () => {
    writeFileSync(stub, '#!/bin/sh\nsleep 5\ntouch "$HOME/marker"\n')
    const start = performance.now()
    const { code } = await runHook(port, JSON.stringify({ session_id: UUID }), ORCA)
    expect(performance.now() - start).toBeLessThan(1500)
    expect(code).toBe(0)
    expectPost(UUID)
    expect(existsSync(marker)).toBe(false)
    await expect.poll(() => existsSync(marker), { timeout: 8000 }).toBe(true)
    expect(statSync(log).mode & 0o777).toBe(0o600)
  }, 10_000)

  it.each([
    ['worker', UUID, { ...ORCA, ORCA_TERMINAL_HANDLE: 'handle' }, 'worker'],
    ['empty handle', UUID, { ...ORCA, ORCA_TERMINAL_HANDLE: '' }, 'worker'],
    ['cli', UUID, { CLAUDE_CODE_ENTRYPOINT: 'cli' }, 'entrypoint'],
    ['sdk-cli', UUID, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, 'entrypoint'],
    ['unset', UUID, {}, 'entrypoint'],
    ['disabled', UUID, { ...ORCA, CCRECALL_HOOK_EXTRACT: 'off' }, 'off'],
    ['invalid', 'bad-id', ORCA, 'UUID'],
    ['uppercase', UUID.toUpperCase(), ORCA, 'UUID'],
    ['option', '--force', ORCA, 'UUID'],
  ] as const)('skips extraction but POSTs for %s', async (_, sessionId, env, reason) => {
    const { stderr } = await runHook(port, JSON.stringify({ session_id: sessionId }), env)
    expectPost(sessionId)
    expect(stderr).toContain(`skip extraction (${reason}`)
    if (reason === 'entrypoint') expect(existsSync(log)).toBe(false)
    else if (reason === 'UUID') expectSkipLog('invalid', 'invalid-uuid')
    else expectSkipLog(UUID, reason)
    expect(existsSync(marker)).toBe(false)
  })

  it('still POSTs if the extraction directory cannot be created', async () => {
    writeFileSync(path.dirname(log), 'not a directory')
    await runHook(port, JSON.stringify({ session_id: UUID }), ORCA)
    expectPost(UUID)
  })

  it('POSTs sessionId to /session/end on normal end', async () => {
    const { code, stderr } = await runHook(port, JSON.stringify({
      session_id: 'abc-123',
      transcript_path: '/tmp/x',
      cwd: '/tmp',
      hook_event_name: 'SessionEnd',
      reason: 'logout',
    }))
    expect(code).toBe(0)
    expect(received).toHaveLength(1)
    expect(received[0].path).toBe('/session/end')
    expect(received[0].method).toBe('POST')
    // wait:false is part of the contract — the hook must never block on the
    // daemon's rescue reindex or Claude Code's exit path aborts it.
    expect(JSON.parse(received[0].body)).toEqual({ sessionId: 'abc-123', wait: false })
    expect(stderr).toContain('harvest start (reason: logout)')
  })

  it('treats 202 as success: logs the queued reindex, reports no failure', async () => {
    server.close()
    await new Promise<void>((resolve) => server.on('close', () => resolve()))
    const ctx = await startMockServer(202, { ok: true, sessionId: 'mock', reindex: 'queued' })
    server = ctx.server

    const { code, stderr } = await runHook(ctx.port, JSON.stringify({
      session_id: 'fresh-1',
      reason: 'other',
      hook_event_name: 'SessionEnd',
    }))
    expect(code).toBe(0)
    expect(stderr).toContain('reindex queued')
    expect(stderr).not.toContain('harvest failed')
    expect(JSON.parse(ctx.received[0].body)).toEqual({ sessionId: 'fresh-1', wait: false })
  })

  it('skips POST when reason is "resume" and logs the skip', async () => {
    const { code, stderr } = await runHook(port, JSON.stringify({
      session_id: UUID,
      reason: 'resume',
      hook_event_name: 'SessionEnd',
    }), ORCA)
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(log)).toBe(false)
    expect(code).toBe(0)
    expect(received).toHaveLength(0)
    expect(stderr).toContain('skip harvest (reason: resume)')
  })

  it('skips POST when session_id is missing and logs the reason', async () => {
    const { code, stderr } = await runHook(port, JSON.stringify({
      reason: 'logout',
      hook_event_name: 'SessionEnd',
    }))
    expect(code).toBe(0)
    expect(received).toHaveLength(0)
    expect(stderr).toContain('skip harvest (reason: logout, no session_id)')
  })

  it('exits 0 and logs on invalid JSON stdin', async () => {
    const { code, stderr } = await runHook(port, 'not valid json {{{')
    expect(code).toBe(0)
    expect(stderr).toContain('failed to parse')
    expect(received).toHaveLength(0)
  })

  it('exits 0 and logs when service unreachable', async () => {
    server.close()
    await new Promise<void>((resolve) => server.on('close', () => resolve()))
    const { code, stderr } = await runHook(port, JSON.stringify({
      session_id: 'x',
      reason: 'logout',
      hook_event_name: 'SessionEnd',
    }))
    expect(code).toBe(0)
    expect(stderr).toContain('harvest error')
  })
})
