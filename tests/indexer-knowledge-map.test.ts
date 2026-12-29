// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import type { AddressInfo } from 'node:net'
import { mkdtemp, mkdir, writeFile, rm, rename, utimes } from 'node:fs/promises'
import { createServer } from '../src/api/server'
import { Database } from '../src/core/database'
import { runIndexer } from '../src/core/indexer'
import { fetchJson } from './fixtures/helpers.js'

const A = '-Users-test-alpha'
const B = '-Users-test-beta'
const C = '-Users-test-gamma'

let tmpDir: string
let baseDir: string
let db: Database
/** Seconds since the epoch; each write gets its own mtime so a rewrite is always seen. */
let clock: number

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrecall-ikm-'))
  baseDir = path.join(tmpDir, 'projects')
  await mkdir(baseDir, { recursive: true })
  db = new Database(path.join(tmpDir, 'test.db'))
  clock = 1_780_000_000
})

afterEach(async () => {
  vi.restoreAllMocks()
  db.close()
  await rm(tmpDir, { recursive: true, force: true })
})

/** A transcript that edits one file; the file name becomes a topic of the session. */
async function writeTranscript(filePath: string, topic: string): Promise<void> {
  const at = clock++
  const stamp = new Date(at * 1000).toISOString()
  const lines = [
    { type: 'user', uuid: `u-${at}`, timestamp: stamp, message: { role: 'user', content: 'please change it' } },
    {
      type: 'assistant', uuid: `a-${at}`, timestamp: stamp,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: `t-${at}`, name: 'Edit', input: { file_path: `/work/${topic}.ts` } }],
      },
    },
  ]
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, lines.map(l => JSON.stringify(l)).join('\n'))
  await utimes(filePath, at, at)
}

const sessionFile = (project: string, session: string): string =>
  path.join(baseDir, project, `${session}.jsonl`)
const subagentFile = (project: string, session: string, agent: string): string =>
  path.join(baseDir, project, session, 'subagents', `${agent}.jsonl`)

function saveMemory(sessionId: string | null, topic: string, projectId: string | null = null): number {
  return db.saveMemoryWithTopics(
    { sessionId, messageId: null, content: `about ${topic}`, type: 'discovery', projectId },
    [topic],
  ).id
}

const runAll = (): Promise<void> => runIndexer(db, undefined, baseDir, undefined, { rebuild: 'all' })
const runChanged = (): Promise<void> => runIndexer(db, undefined, baseDir, undefined, { rebuild: 'changed' })

const mapRows = (): unknown[] => db.rawAll(
  'SELECT project_id, topic_key, mention_count, last_touched FROM knowledge_map ORDER BY project_id, topic_key',
)
const topicsOf = (project: string): string[] => db.rawAll<{ topic_key: string }>(
  `SELECT topic_key FROM knowledge_map WHERE project_id = '${project}' ORDER BY topic_key`,
).map(r => r.topic_key)

/** The map as it stands must be what rebuilding every known project produces. */
function expectMapMatchesFullRebuild(): void {
  const actual = mapRows()
  for (const p of db.getProjects()) db.rebuildKnowledgeMap(p.id)
  expect(actual).toEqual(mapRows())
  expect(actual.length).toBeGreaterThan(0)
}

/** Run one incremental round and return the projects it rebuilt. */
async function rebuiltByChangedRun(): Promise<string[]> {
  const spy = vi.spyOn(db, 'rebuildKnowledgeMap')
  await runChanged()
  const ids = spy.mock.calls.map(c => c[0])
  spy.mockRestore()
  return [...ids].sort()
}

/** Three projects: A has two sessions (one with two subagents), B and C one each. */
async function seed(): Promise<void> {
  await writeTranscript(sessionFile(A, 'a1'), 'alpha-one')
  await writeTranscript(sessionFile(A, 'a2'), 'alpha-two')
  await writeTranscript(subagentFile(A, 'a1', 'agent-x'), 'agent-xray')
  await writeTranscript(subagentFile(A, 'a1', 'agent-y'), 'agent-yankee')
  await writeTranscript(sessionFile(B, 'b1'), 'beta-one')
  await writeTranscript(sessionFile(C, 'c1'), 'gamma-one')
  await runAll()
  saveMemory('a1', 'memory-alpha')
  saveMemory('b1', 'memory-beta')
  await runAll()
}

describe("runIndexer rebuild: 'changed'", () => {
  beforeEach(seed)

  it('rebuilds nothing when nothing changed', async () => {
    expect(await rebuiltByChangedRun()).toEqual([])
    expectMapMatchesFullRebuild()
  })

  const cases: Array<{ name: string; change: () => Promise<void> | void; rebuilt: string[] }> = [
    { name: 'a session was edited', change: () => writeTranscript(sessionFile(A, 'a1'), 'alpha-new'), rebuilt: [A] },
    { name: 'a session was added', change: () => writeTranscript(sessionFile(B, 'b2'), 'beta-two'), rebuilt: [B] },
    { name: 'a session left the disk', change: () => rm(sessionFile(A, 'a2')), rebuilt: [A] },
    {
      name: 'an archived session came back',
      change: async () => {
        await rm(sessionFile(A, 'a2'))
        await runChanged()
        await writeTranscript(sessionFile(A, 'a2'), 'alpha-back')
      },
      rebuilt: [A],
    },
    { name: 'a subagent was added', change: () => writeTranscript(subagentFile(B, 'b1', 'agent-z'), 'agent-zulu'), rebuilt: [B] },
    { name: 'a subagent was edited', change: () => writeTranscript(subagentFile(A, 'a1', 'agent-x'), 'agent-new'), rebuilt: [A] },
    { name: 'a subagent was deleted', change: () => rm(subagentFile(A, 'a1', 'agent-x')), rebuilt: [A] },
    {
      name: 'a session moved to another project',
      change: async () => {
        await rm(sessionFile(A, 'a2'))
        await writeTranscript(sessionFile(B, 'a2'), 'alpha-two')
      },
      rebuilt: [A, B],
    },
    {
      name: 'a session moved and its old project folder is gone',
      change: async () => {
        await rm(path.join(baseDir, C), { recursive: true })
        await writeTranscript(sessionFile(B, 'c1'), 'gamma-one')
      },
      rebuilt: [B, C],
    },
    {
      name: 'a memory was deleted by this process',
      change: () => {
        const [row] = db.rawAll<{ id: number }>("SELECT id FROM memories WHERE content = 'about memory-beta'")
        expect(db.deleteMemory(row.id)).toBe(true)
      },
      rebuilt: [B],
    },
    {
      name: 'a memory was saved before its session was indexed',
      change: async () => {
        saveMemory('c2', 'early-bird')
        await writeTranscript(sessionFile(C, 'c2'), 'gamma-two')
      },
      rebuilt: [C],
    },
    {
      name: 'a project with a waiting memory got its first, empty folder',
      change: async () => {
        saveMemory(null, 'waiting-topic', '-Users-test-new')
        await mkdir(path.join(baseDir, '-Users-test-new'))
      },
      rebuilt: ['-Users-test-new'],
    },
  ]

  it.each(cases)('$name → same map as a full rebuild', async ({ change, rebuilt }) => {
    await change()
    expect(await rebuiltByChangedRun()).toEqual(rebuilt)
    expectMapMatchesFullRebuild()
  })

  it('counts a deleted subagent\'s memory in the project the memory itself names', async () => {
    // A subagent's memories stay out of the map while its session row exists.
    // Once that row is gone they count for memories.project_id, which still
    // names A although the session had moved to B.
    saveMemory('a1/agent-x', 'orphan-topic')
    await runAll()
    expect(topicsOf(A)).not.toContain('orphan-topic')

    await writeTranscript(sessionFile(B, 'a1'), 'alpha-one')
    await rm(sessionFile(A, 'a1'))
    await rename(path.join(baseDir, A, 'a1'), path.join(baseDir, B, 'a1'))
    await runChanged()
    expectMapMatchesFullRebuild()

    await rm(subagentFile(B, 'a1', 'agent-x'))
    expect(await rebuiltByChangedRun()).toEqual([A, B])
    expect(topicsOf(A)).toContain('orphan-topic')
    expectMapMatchesFullRebuild()

    // It comes back: the memory leaves A again.
    await writeTranscript(subagentFile(B, 'a1', 'agent-x'), 'agent-xray')
    expect(await rebuiltByChangedRun()).toEqual([A, B])
    expect(topicsOf(A)).not.toContain('orphan-topic')
    expectMapMatchesFullRebuild()
  })

  it('keeps project stats current for every project, rebuilt or not', async () => {
    await writeTranscript(sessionFile(A, 'a3'), 'alpha-three')
    await rm(sessionFile(B, 'b1'))
    await runChanged()
    const actual = db.getProjects()
    for (const p of actual) db.updateProjectStats(p.id)
    expect(actual).toEqual(db.getProjects())
    expect(actual.find(p => p.id === A)!.sessionCount).toBe(3)
  })

  it('a project whose rebuild failed is retried by the next round', async () => {
    await writeTranscript(sessionFile(A, 'a1'), 'alpha-new')
    vi.spyOn(db, 'rebuildKnowledgeMap').mockImplementationOnce(() => { throw new Error('database is locked') })
    await expect(runChanged()).rejects.toThrow('database is locked')
    vi.restoreAllMocks()

    // The session is indexed already, so only the remembered project can bring it back.
    expect(await rebuiltByChangedRun()).toEqual([A])
    expect(topicsOf(A)).toContain('alpha-new')
    expectMapMatchesFullRebuild()
  })

  it('a rebuild that is rolled back does not count as done', () => {
    const [row] = db.rawAll<{ id: number }>("SELECT id FROM memories WHERE content = 'about memory-beta'")
    db.deleteMemory(row.id)
    expect(() => db.runTransaction(() => {
      db.rebuildKnowledgeMap(B)
      throw new Error('rolled back')
    })).toThrow('rolled back')
    expect(db.getStaleKnowledgeMaps()).toEqual([B])
  })

  it('a memory deleted from a project never seen on disk does not break the round', async () => {
    const unknown = '-Users-test-unknown'
    const id = saveMemory(null, 'kept-out', unknown)
    saveMemory(null, 'still-there', unknown)
    db.deleteMemory(id)
    expect(await rebuiltByChangedRun()).toEqual([])
    expectMapMatchesFullRebuild()
  })

  it('a change left behind by a round that died while indexing is picked up later', async () => {
    await writeTranscript(sessionFile(A, 'a1'), 'alpha-new')
    await writeTranscript(sessionFile(B, 'b1'), 'beta-new')
    const real = db.indexSession.bind(db)
    vi.spyOn(db, 'indexSession').mockImplementation((params) => {
      if (params.sessionId === 'b1') throw new Error('disk I/O error')
      real(params)
    })
    await expect(runChanged()).rejects.toThrow('disk I/O error')
    vi.restoreAllMocks()

    expect(await rebuiltByChangedRun()).toEqual([A, B])
    expectMapMatchesFullRebuild()
  })
})

describe("runIndexer rebuild: 'all'", () => {
  beforeEach(seed)

  it('rebuilds every project, and is what callers get without the option', async () => {
    const spy = vi.spyOn(db, 'rebuildKnowledgeMap')
    await runAll()
    expect(spy.mock.calls.map(c => c[0]).sort()).toEqual([A, B, C])
    spy.mockClear()
    await runIndexer(db, undefined, baseDir)
    expect(spy.mock.calls.map(c => c[0]).sort()).toEqual([A, B, C])
  })

  it('includes a project that lost a session and left the disk', async () => {
    await rm(path.join(baseDir, C), { recursive: true })
    await writeTranscript(sessionFile(B, 'c1'), 'gamma-one')
    await runAll()
    expect(topicsOf(C)).toEqual([])
    expectMapMatchesFullRebuild()
  })

  it('repairs what another process changed', async () => {
    db.rawExec("DELETE FROM memories WHERE content = 'about memory-beta'")
    await runAll()
    expect(topicsOf(B)).not.toContain('memory-beta')
    expectMapMatchesFullRebuild()
  })
})

describe('event loop during a full rebuild', () => {
  const PROJECTS = 40

  beforeEach(async () => {
    for (let i = 0; i < PROJECTS; i++) {
      await writeTranscript(sessionFile(`-Users-test-p${i}`, `s${i}`), `topic-${i}`)
    }
    await runAll()
  })

  it('lets other work in between any two projects', async () => {
    let sinceLastTurn = 0
    let longestStreak = 0
    let rebuilds = 0
    const real = db.rebuildKnowledgeMap.bind(db)
    vi.spyOn(db, 'rebuildKnowledgeMap').mockImplementation((id) => {
      real(id)
      rebuilds++
      longestStreak = Math.max(longestStreak, ++sinceLastTurn)
    })
    let running = true
    const turn = (): void => {
      sinceLastTurn = 0
      if (running) setImmediate(turn)
    }
    setImmediate(turn)
    await runAll()
    running = false

    expect(rebuilds).toBe(PROJECTS)
    expect(longestStreak).toBe(1)
  })

  it('answers an HTTP request before the rebuild is over', async () => {
    const server = createServer(db)
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`
      const real = db.rebuildKnowledgeMap.bind(db)
      let rebuilds = 0
      let request: Promise<number> | null = null
      vi.spyOn(db, 'rebuildKnowledgeMap').mockImplementation((id) => {
        real(id)
        rebuilds++
        // Block as a large project would, so loopback I/O is ready by the next turn.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
        request ??= fetchJson(url).then(() => rebuilds)
      })
      await runAll()
      expect(rebuilds).toBe(PROJECTS)
      expect(await request!).toBeLessThan(PROJECTS)
    } finally {
      await new Promise(resolve => { server.close(resolve) })
    }
  })
})

describe('overlapping rounds', () => {
  beforeEach(seed)

  it.each(['all', 'changed'] as const)(
    "a session indexed after its project was rebuilt still reaches the map (second round: '%s')",
    async (second) => {
      const real = db.rebuildKnowledgeMap.bind(db)
      const order: string[] = []
      let other: Promise<void> | null = null
      // Start the second round as soon as the first has rebuilt one project.
      vi.spyOn(db, 'rebuildKnowledgeMap').mockImplementation((id) => {
        real(id)
        order.push(id)
        other ??= (async () => {
          await writeTranscript(sessionFile(id, 'late'), 'late-topic')
          await runIndexer(db, undefined, baseDir, undefined, { rebuild: second })
        })()
      })
      await runAll()
      await other!
      vi.restoreAllMocks()

      expect(topicsOf(order[0])).toContain('late-topic')
      expectMapMatchesFullRebuild()
      expect(await rebuiltByChangedRun()).toEqual([])
    },
  )

  it('two rounds started together leave the same map and stats as one', async () => {
    await writeTranscript(sessionFile(A, 'a1'), 'alpha-new')
    await writeTranscript(sessionFile(B, 'b2'), 'beta-two')
    await rm(sessionFile(C, 'c1'))
    await Promise.all([runAll(), runChanged()])
    expectMapMatchesFullRebuild()
    const actual = db.getProjects()
    for (const p of actual) db.updateProjectStats(p.id)
    expect(actual).toEqual(db.getProjects())
  })
})
