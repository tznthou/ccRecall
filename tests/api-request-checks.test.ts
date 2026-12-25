// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { Database } from '../src/core/database.js'
import { createServer } from '../src/api/server.js'
import * as tokenBudget from '../src/core/token-budget.js'

vi.mock('../src/core/token-budget.js', async (importActual) => {
  const actual = await importActual<typeof tokenBudget>()
  return { ...actual, applyRowBudget: vi.fn(actual.applyRowBudget) }
})

let tmpDir: string
let db: Database
let server: http.Server
let port: number

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrecall-request-checks-'))
  vi.stubEnv('CCRECALL_RECALL_TELEMETRY_PATH', path.join(tmpDir, 'telemetry.jsonl'))
  db = new Database(path.join(tmpDir, 'test.db'))
  const id = db.saveMemory({
    sessionId: null, messageId: null, type: 'decision', content: 'sqlite checkpoint note', projectId: 'p',
  })
  db.saveMemoryTopics(id, 'p', ['sqlite'])
  server = createServer(db)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port
  vi.mocked(tokenBudget.applyRowBudget).mockClear()
})

afterEach(async () => {
  server.close()
  db.close()
  vi.unstubAllEnvs()
  await rm(tmpDir, { recursive: true, force: true })
})

function send(
  method: string, target: string, opts: { origin?: string; body?: string } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: target, method,
      headers: opts.origin === undefined ? {} : { Origin: opts.origin },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({
        status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()),
      }))
    })
    req.on('error', reject)
    req.end(opts.body)
  })
}

const FORBIDDEN = { status: 403, body: { error: 'cross-origin requests forbidden' } }

describe('origin check', () => {
  // The unfinished requests answer 400 (or an empty 200) once the origin is
  // accepted, so a 403 here also proves the origin is checked first.
  const requests: Array<[string, string, string | undefined, { status: number; body: unknown }]> = [
    ['GET', '/session/last', undefined, { status: 400, body: { error: 'cwd query parameter required' } }],
    ['GET', '/memory/query', undefined, {
      status: 200,
      body: { memories: [], totalTokenEstimate: 0, droppedCount: 0, truncated: false, query: '', limit: 5 },
    }],
    ['GET', '/memory/prompt', undefined, { status: 400, body: { error: 'project is required' } }],
    ['GET', '/memory/startup', undefined, { status: 400, body: { error: 'project is required' } }],
    ['POST', '/session/end', '{not json', { status: 400, body: { error: 'invalid JSON body' } }],
  ]

  it.each(requests)('%s %s rejects other origins before anything else', async (method, target, body, accepted) => {
    for (const origin of ['https://evil.example.com', 'http://127.0.0.1.evil.example.com', 'null']) {
      expect(await send(method, target, { origin, body }), origin).toEqual(FORBIDDEN)
    }
    for (const origin of [undefined, 'http://127.0.0.1:3000', 'http://localhost']) {
      expect(await send(method, target, { origin, body }), String(origin)).toEqual(accepted)
    }
  })

  it('does not apply to /health or unknown paths', async () => {
    const origin = 'https://evil.example.com'
    expect((await send('GET', '/health', { origin })).status).toBe(200)
    expect(await send('GET', '/nope', { origin })).toEqual({ status: 404, body: { error: 'Not found' } })
  })

  it('a rejected request does not mark the memory as used', async () => {
    const origin = 'https://evil.example.com'
    await send('GET', '/memory/query?q=sqlite', { origin })
    await send('GET', '/memory/startup?project=p', { origin })
    await send('GET', '/memory/prompt?project=p&q=sqlite&sessionId=s', { origin })
    expect(db.rawAll('SELECT access_count FROM memories')).toEqual([{ access_count: 0 }])
  })
})

describe('limit and maxTokens parameters', () => {
  // Raw value (undefined = parameter absent) → value the route ends up using.
  type Cases = Array<[string | undefined, number | null]>
  const unusable = (fallback: number | null): Cases =>
    [undefined, '', 'abc', '0', '-3', '0.9'].map(raw => [raw, fallback])
  const usable: Cases = [['1', 1], ['3', 3], ['3.9', 3], ['4abc', 4]]

  const withParam = (target: string, name: string, raw: string | undefined) =>
    raw === undefined ? target : `${target}&${name}=${raw}`
  const budgetUsed = () => vi.mocked(tokenBudget.applyRowBudget).mock.lastCall?.[1] ?? null

  it.each([...unusable(5), ...usable, ['250', 250]] as Cases)('/memory/query limit=%s → %s', async (raw, want) => {
    const { body } = await send('GET', withParam('/memory/query?q=sqlite', 'limit', raw))
    expect(body).toMatchObject({ limit: want })
  })

  it.each([...unusable(null), ...usable, ['9999', 9999]] as Cases)('/memory/query maxTokens=%s → %s', async (raw, want) => {
    await send('GET', withParam('/memory/query?q=sqlite', 'maxTokens', raw))
    expect(budgetUsed()).toBe(want)
  })

  it.each([...unusable(5), ...usable, ['250', 250]] as Cases)('/memory/startup limit=%s → %s', async (raw, want) => {
    const { body } = await send('GET', withParam('/memory/startup?project=p', 'limit', raw))
    expect(body).toMatchObject({ limit: want })
  })

  it.each([...unusable(400), ...usable, ['9999', 9999]] as Cases)('/memory/startup maxTokens=%s → %s', async (raw, want) => {
    await send('GET', withParam('/memory/startup?project=p', 'maxTokens', raw))
    expect(budgetUsed()).toBe(want)
  })

  it.each([...unusable(2), ...usable, ['5', 5], ['6', 5]] as Cases)('/memory/prompt limit=%s → %s', async (raw, want) => {
    const lookup = vi.spyOn(db, 'getMemoriesByTopicRelevance')
    await send('GET', withParam('/memory/prompt?project=p&q=sqlite&sessionId=s', 'limit', raw))
    // The route asks for 5 more than its limit so already-seen rows can drop out.
    expect(lookup.mock.lastCall?.[2]).toBe(want! + 5)
  })

  it.each([...unusable(170), ...usable, ['400', 400], ['401', 400]] as Cases)('/memory/prompt maxTokens=%s → %s', async (raw, want) => {
    await send('GET', withParam('/memory/prompt?project=p&q=sqlite&sessionId=s', 'maxTokens', raw))
    expect(budgetUsed()).toBe(want)
  })
})
