#!/usr/bin/env node
// ccRecall SessionEnd hook — marks the session ended and starts extraction for Orca chat.
// Wired via ~/.claude/settings.json hooks.SessionEnd. Non-blocking.
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, constants, fchmodSync, openSync, readlinkSync, writeSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { CCRECALL_FILE_MODE, ensureCcrecallDir } from './lib/secure-dir.mjs'

const PORT = Number(process.env.CCRECALL_PORT ?? 7749)
const HOST = '127.0.0.1'
const TIMEOUT_MS = 5000

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

// Strip CR/LF and other control chars so attacker-controlled response bodies
// can't forge log entries when interpolated into console.error.
function sanitizeForLog(s) {
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
}

function processInfo(pid) {
  const output = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,comm='], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 200,
  })
  const match = /^\s*(\d+)\s+(.+)$/.exec(output.trim())
  if (!match) throw new Error('missing process information')
  let command = match[2]
  if (process.platform === 'linux') {
    // Linux comm is limited to 15 bytes and reflects thread renames.
    // Node 24, for example, renames its main thread to MainThread.
    try {
      command = readlinkSync(`/proc/${pid}/exe`)
    } catch {
      // Fall back to ps when the executable link is inaccessible.
    }
  }
  return { ppid: Number(match[1]), name: path.basename(command) }
}

function isOrcaChat() {
  try {
    // Only skip wrappers between the hook and CC (which may itself be node).
    // A shell *above* CC is significant: nested claude -p inherits Orca's env.
    let cc = processInfo(process.ppid)
    let shells = 0
    while (['sh', 'bash', 'zsh', 'dash'].includes(cc.name)) {
      if (shells === 2) return false
      shells++
      cc = processInfo(cc.ppid)
    }
    return processInfo(cc.ppid).name === 'orca-provider-exec'
  } catch {
    return false
  }
}

function extractionSkipReason(sessionId) {
  // Match scripts/backfill-extract.sh before handing it a positional argument.
  if (typeof sessionId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sessionId)) {
    return 'invalid-uuid'
  }
  if (process.env.CCRECALL_HOOK_EXTRACT === 'off') return 'off'
  if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'orca') return 'entrypoint'
  if ('ORCA_TERMINAL_HANDLE' in process.env) return 'worker'
  if (!isOrcaChat()) return 'parent'
}

const skipMessages = {
  'invalid-uuid': 'UUID required',
  entrypoint: 'entrypoint is not orca',
  parent: 'parent is not orca-provider-exec',
}

function extractionError(err) {
  console.error(`[ccRecall] extraction launch failed: ${sanitizeForLog(err.message)}`)
}

function startExtraction(sessionId) {
  const skip = extractionSkipReason(sessionId)
  if (skip) {
    console.error(`[ccRecall] skip extraction (${skipMessages[skip] ?? skip})`)
    if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'orca') return
  }

  const dir = path.join(os.homedir(), '.ccrecall')
  ensureCcrecallDir(dir)
  const log = path.join(dir, 'hook-extract.log')
  // Repair existing files too, without following a symlink.
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const fd = openSync(log, flags, CCRECALL_FILE_MODE)
  try {
    fchmodSync(fd, CCRECALL_FILE_MODE)
    if (skip) {
      const id = skip === 'invalid-uuid' ? 'invalid' : sessionId
      writeSync(fd, `${new Date().toISOString()} ${id} ${skip}\n`)
      return
    }
  } finally {
    closeSync(fd)
  }

  const env = { ...process.env, CCRECALL_HOOK_EXTRACT: 'off' }
  delete env.CLAUDE_CODE_ENTRYPOINT
  for (const key of Object.keys(env)) {
    if (key.startsWith('ORCA_')) delete env[key]
  }
  // Test override for a stub, including live SessionEnd cancellation tests.
  const script = process.env.CCRECALL_HOOK_EXTRACT_SCRIPT ||
    fileURLToPath(new URL('../scripts/backfill-extract.sh', import.meta.url))

  // Claude Code can cancel even a detached child. Let sh exit immediately
  // so the background job is reparented before the hook waits on the daemon.
  const child = spawn('/bin/sh', [
    '-c', 'umask 077; "$1" --hook "$2" </dev/null >>"$3" 2>&1 &',
    'ccrecall-hook', script, sessionId, log,
  ], { detached: true, stdio: 'ignore', env })
  child.on('error', extractionError)
  child.unref()
}

function postSessionEnd(sessionId) {
  return new Promise((resolve) => {
    // wait:false — never block on the daemon's rescue reindex. Claude Code
    // aborts SessionEnd hooks ~1.3-1.6s into its exit path, and a rescue
    // reindex takes ~1.55s, so blocking got this hook killed ("Hook
    // cancelled") on every one-shot session and threw away the diagnostics
    // below. The daemon still reindexes; /session/last joins that same run.
    const payload = JSON.stringify({ sessionId, wait: false })
    const req = http.request({
      hostname: HOST,
      port: PORT,
      path: '/session/end',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: TIMEOUT_MS,
    }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        // 202 = session wasn't indexed yet and the daemon queued a reindex for
        // it. Expected on one-shot sessions, not a failure.
        if (res.statusCode === 202) {
          console.error('[ccRecall] reindex queued (session not indexed yet; /session/last will join that run)')
          resolve()
          return
        }
        if (res.statusCode !== 200) {
          console.error(`[ccRecall] harvest failed ${res.statusCode}: ${sanitizeForLog(body.slice(0, 200))}`)
          resolve()
          return
        }
        resolve()
      })
    })
    req.on('error', (err) => {
      console.error(`[ccRecall] harvest error: ${err.message} (is the service running on :${PORT}?)`)
      resolve()
    })
    req.on('timeout', () => {
      console.error(`[ccRecall] harvest timeout after ${TIMEOUT_MS}ms`)
      req.destroy()
      resolve()
    })
    req.write(payload)
    req.end()
  })
}

async function main() {
  let input
  try {
    const raw = await readStdin()
    input = raw ? JSON.parse(raw) : {}
  } catch (err) {
    console.error(`[ccRecall] failed to parse hook input: ${err.message}`)
    return
  }

  // Every path logs its reason to stderr so the reason distribution can be
  // aggregated later — harvest misses were undiagnosable when skips were silent.
  const reason = sanitizeForLog(String(input.reason ?? 'unknown'))

  // 'resume' means session is continuing, not ending — skip harvest.
  if (input.reason === 'resume') {
    console.error('[ccRecall] skip harvest (reason: resume)')
    return
  }

  const sessionId = input.session_id
  if (!sessionId) {
    console.error(`[ccRecall] skip harvest (reason: ${reason}, no session_id)`)
    return
  }

  console.error(`[ccRecall] harvest start (reason: ${reason})`)
  try {
    startExtraction(sessionId)
  } catch (err) {
    extractionError(err)
  }
  await postSessionEnd(sessionId)
}

main().catch((err) => {
  console.error(`[ccRecall] unexpected error: ${err.message}`)
})
