// SPDX-License-Identifier: Apache-2.0
import * as z from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Database, KeyedMemory, MemoryOrigin } from '../core/database.js'
import { normaliseMessageUuid } from '../core/database.js'
import { MemoryService } from '../core/memory-service.js'
import type { Memory, MemoryType, KnowledgeDepth } from '../core/types.js'
import { deriveDepth } from '../core/types.js'
import { normalizeTopicKey, extractTopicsFromContent } from '../core/topic-extractor.js'
import {
  applyRowBudget,
  approximateTokens,
  truncateToChars,
  DEFAULT_MAX_TOKENS,
  DEFAULT_PER_ROW_CHAR_CAP,
} from '../core/token-budget.js'
import { appendRecallTelemetry } from '../core/recall-telemetry.js'

// Reserve tokens for trailer + possible unmatched-keyword note before
// selecting memory rows, so final text respects the maxTokens target.
const TRAILER_RESERVE_TOKENS = 20

const MEMORY_TYPES = ['decision', 'discovery', 'preference', 'pattern', 'feedback', 'query'] as const

type McpTextResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: true
}

function textResult(text: string): McpTextResult {
  return { content: [{ type: 'text' as const, text }] }
}

function textError(prefix: string, err: unknown): McpTextResult {
  const msg = err instanceof Error ? err.message : String(err)
  return { content: [{ type: 'text' as const, text: `${prefix}: ${msg}` }], isError: true }
}

const recallQueryInput = {
  query: z.string().min(1).describe('FTS5 search query (keywords or phrase), or one exact memory key to read all that is stored of it'),
  projectId: z.string().min(1).describe(
    'Project ID: the cwd with EVERY character outside [A-Za-z0-9] replaced by "-", ' +
    'one dash per character. Spaces, dots, underscores and CJK all become dashes, ' +
    'not just slashes: "/Users/foo/my project" -> "-Users-foo-my-project". ' +
    'This is how Claude Code names the folders under ~/.claude/projects/; ' +
    'an id derived any other way silently matches nothing.',
  ),
  limit: z.number().int().positive().max(50).optional().describe('Max results (default 10, max 50)'),
  maxTokens: z.number().int().positive().max(2000).optional().describe(
    `Approximate total output token budget (default ${DEFAULT_MAX_TOKENS}). Results are truncated with per-row ellipsis and a trailer so clipping is always visible. An exact-key lookup is not truncated unless you set this.`,
  ),
}

function formatMemoryLine(m: Memory): string {
  const conf = m.confidence !== 1 ? ` (conf ${m.confidence.toFixed(2)})` : ''
  return `- [${m.type}]${conf} ${truncateToChars(m.content, DEFAULT_PER_ROW_CHAR_CAP)}`
}

function takeWithinBudget(
  memories: Memory[],
  budget: number,
): { taken: string[]; takenIds: number[]; dropped: number; usedTokens: number } {
  const taken: string[] = []
  const takenIds: number[] = []
  let used = 0
  for (let i = 0; i < memories.length; i++) {
    const line = formatMemoryLine(memories[i])
    const cost = approximateTokens(line)
    if (used + cost > budget) {
      return { taken, takenIds, dropped: memories.length - i, usedTokens: used }
    }
    taken.push(line)
    takenIds.push(memories[i].id)
    used += cost
  }
  return { taken, takenIds, dropped: 0, usedTokens: used }
}

export interface FormattedResult {
  text: string
  emittedIds: number[]
}

export function formatMemories(
  memories: Memory[],
  query: string,
  maxTokens: number = DEFAULT_MAX_TOKENS,
): FormattedResult {
  if (memories.length === 0) return { text: `No memories found for: ${query}`, emittedIds: [] }
  const memoryBudget = Math.max(0, maxTokens - TRAILER_RESERVE_TOKENS)
  const { taken, takenIds, dropped } = takeWithinBudget(memories, memoryBudget)
  if (dropped > 0) taken.push(`(... +${dropped} more memories truncated)`)
  return { text: taken.join('\n'), emittedIds: takenIds }
}

/** The key a query names, or null when it is an ordinary search.
 *
 *  Accepts the handle as the hooks print it (`[key: slug]`). A bare word never
 *  counts: it is far more likely a search term, and treating it as a key would
 *  let one memory filed under `apache` replace every result for "apache". */
function parseKeyQuery(query: string): string | null {
  const key = query.trim().replace(/^\[(?:key:\s*)?([^\]]+)\]$/, '$1').trim()
  return /[-_]/.test(key) && !/\s/.test(key) ? key : null
}

const KEY_CUT_NOTE = '(cut to fit maxTokens — repeat without maxTokens for the rest)'
const COMPRESSED_NOTE = '(compressed: original text no longer stored)'

/** Key lookups return everything stored. The caller has already seen the
 *  excerpt and is asking for the rest, so the per-row cap and default budget
 *  that keep search results short would hand back the same excerpt again.
 *
 *  Stored is not always whole: a memory compressed before v28 has only a short
 *  summary left, and that has to be said or it reads as the full memory. */
function formatKeyedMemories(
  memories: KeyedMemory[],
  currentProjectId: string,
  maxTokens?: number,
): FormattedResult {
  const render = (content: string, m: KeyedMemory): string => {
    const conf = m.confidence !== 1 ? ` (conf ${m.confidence.toFixed(2)})` : ''
    const from = m.projectId === currentProjectId ? '' : ` (${m.projectId ? `project: ${m.projectId}` : 'global'})`
    const compressed = m.compressed ? ` ${COMPRESSED_NOTE}` : ''
    return `- [${m.type}]${conf}${from}${compressed} ${content}`
  }
  const { emitted, droppedCount, truncated } = applyRowBudget(memories, maxTokens ?? Infinity, Infinity, {
    costOf: (content, m) => approximateTokens(render(content, m)) + 1,
    reservedTokens: approximateTokens(KEY_CUT_NOTE),
    minimumOneRow: true,
  })
  const lines = emitted.map(m => render(m.content, m))
  if (truncated || droppedCount > 0) lines.push(KEY_CUT_NOTE)
  return { text: lines.join('\n'), emittedIds: emitted.map(m => m.id) }
}

export function recallQueryHandler(
  db: Database,
  memoryService: MemoryService,
  args: { query: string; projectId: string; limit?: number; maxTokens?: number },
): McpTextResult {
  const limit = args.limit ?? 10
  try {
    const key = parseKeyQuery(args.query)
    const keyed = key ? db.getMemoriesByKey(key, args.projectId, limit) : []
    const { text, emittedIds } = keyed.length > 0
      ? formatKeyedMemories(keyed, args.projectId, args.maxTokens)
      : formatMemories(db.queryMemories(args.query, limit, args.projectId), args.query, args.maxTokens)
    // Phase 4c: touch only memories that actually reached the caller.
    // Budget-dropped rows are not "surfaced" — bumping their access_count
    // would skew decay / compression toward unused content.
    memoryService.touch(emittedIds, 'recall_query')
    // hitCount uses emittedIds (post-budget) to match HTTP /memory/query
    // semantics — telemetry records what reached the caller, not raw DB hits.
    appendRecallTelemetry({
      query: args.query,
      hitCount: emittedIds.length,
      projectId: args.projectId,
      limit,
      maxTokens: args.maxTokens ?? null,
    })
    return textResult(text)
  } catch (err) {
    return textError('Error querying memories', err)
  }
}

const recallSaveInput = {
  content: z.string().min(1).describe('Memory content — the fact or insight to remember'),
  type: z.enum(MEMORY_TYPES).describe('Memory category'),
  sessionId: z.string().nullable().optional().describe('Origin session ID (optional)'),
  messageId: z.string().nullable().optional().describe(
    'The uuid of the single message this memory came from. Post-session ' +
    'extraction reads it from the transcript header (`--- human [<uuid>] ---`). ' +
    'Checked against the messages of the session named in sessionId: a uuid ' +
    'that session does not hold is dropped and the memory is saved without it, ' +
    'so omit this rather than guess. Storing a citation does not assert that ' +
    'the cited message proves the memory — it records where it came from.',
  ),
  confidence: z.number().min(0).max(1).optional().describe('Confidence 0-1 (default 1)'),
  projectId: z.string().nullable().optional().describe(
    'Project ID for scoped queries. Session-backed memories derive this from sessions.project_id automatically. Omit projectId for knowledge reusable across all projects.',
  ),
  key: z.string().min(1).max(100).optional().describe(
    'Stable hyphenated slug for dedup (e.g. "sqlite-wal-truncate-checkpoint"). Same (projectId, key) updates instead of creating a duplicate.',
  ),
  origin: z.enum(['explicit', 'agent-inferred']).optional().describe(
    'Who is writing. Leave unset (defaults to "explicit") whenever a human is in ' +
    'the conversation — including when you decide on your own that something is ' +
    'worth saving mid-session. Set "agent-inferred" ONLY from the automated ' +
    'post-session extraction pass, which reads a finished transcript with nobody ' +
    'watching. The difference is enforced: an agent-inferred save will not ' +
    'overwrite an existing explicit memory under the same key.',
  ),
}

interface TopicCluster {
  topic: string
  depth: KnowledgeDepth
  mentionCount: number
  memories: Memory[]
}

export function formatContextResult(
  clusters: TopicCluster[],
  unmatchedKeywords: string[],
  fallbackMemories: Memory[] | null,
  keywords: string[],
  maxTokens: number = DEFAULT_MAX_TOKENS,
): FormattedResult {
  if (clusters.length === 0 && (!fallbackMemories || fallbackMemories.length === 0)) {
    return { text: `No relevant memories for: ${keywords.join(', ')}`, emittedIds: [] }
  }
  let remaining = Math.max(0, maxTokens - TRAILER_RESERVE_TOKENS)
  const mainHeader = `# Relevant memories for: ${keywords.join(', ')}`
  remaining -= approximateTokens(mainHeader)
  const parts: string[] = [mainHeader, '']
  const emittedIds: number[] = []
  let totalDropped = 0
  for (const c of clusters) {
    const clusterHeader = `## Topic: ${c.topic} (${c.depth}, ${c.mentionCount} mentions)`
    const headerCost = approximateTokens(clusterHeader)
    if (remaining < headerCost) {
      totalDropped += c.memories.length
      continue
    }
    parts.push(clusterHeader)
    remaining -= headerCost
    if (c.memories.length === 0) {
      parts.push('(no memories linked yet)')
    } else {
      const result = takeWithinBudget(c.memories, remaining)
      parts.push(...result.taken)
      remaining -= result.usedTokens
      totalDropped += result.dropped
      emittedIds.push(...result.takenIds)
    }
    parts.push('')
  }
  if (fallbackMemories && fallbackMemories.length > 0) {
    const fbHeader = '## FTS fallback (no topic match)'
    const headerCost = approximateTokens(fbHeader)
    if (remaining < headerCost) {
      totalDropped += fallbackMemories.length
    } else {
      parts.push(fbHeader)
      const result = takeWithinBudget(fallbackMemories, remaining - headerCost)
      parts.push(...result.taken)
      totalDropped += result.dropped
      emittedIds.push(...result.takenIds)
      parts.push('')
    }
  }
  if (totalDropped > 0) {
    parts.push(`(... +${totalDropped} more memories truncated)`)
  }
  if (unmatchedKeywords.length > 0) {
    parts.push(`(No topic match for: ${unmatchedKeywords.join(', ')})`)
  }
  return { text: parts.join('\n').trimEnd(), emittedIds }
}

const recallContextInput = {
  projectId: z.string().min(1).describe(
    'Project ID: the cwd with EVERY character outside [A-Za-z0-9] replaced by "-", ' +
    'one dash per character. Spaces, dots, underscores and CJK all become dashes, ' +
    'not just slashes: "/Users/foo/my project" -> "-Users-foo-my-project". ' +
    'This is how Claude Code names the folders under ~/.claude/projects/; ' +
    'an id derived any other way silently matches nothing.',
  ),
  keywords: z.array(z.string().min(1)).min(1).describe('Candidate topic keywords (e.g. ["typescript", "mcp"])'),
  memoryLimit: z.number().int().positive().max(20).optional().describe('Max memories per topic (default 5)'),
  maxTokens: z.number().int().positive().max(2000).optional().describe(
    `Approximate total output token budget (default ${DEFAULT_MAX_TOKENS}). Results are truncated with per-row ellipsis and a trailer so clipping is always visible.`,
  ),
}

export function recallContextHandler(
  db: Database,
  memoryService: MemoryService,
  args: { projectId: string; keywords: string[]; memoryLimit?: number; maxTokens?: number },
): McpTextResult {
  try {
    const memoryLimit = args.memoryLimit ?? 5
    const normalized = args.keywords
      .map(k => ({ raw: k, key: normalizeTopicKey(k) }))
      .filter((x): x is { raw: string; key: string } => x.key !== null)

    const clusters: TopicCluster[] = []
    const unmatched: string[] = []

    for (const { raw, key } of normalized) {
      const topic = db.getTopic(key, args.projectId)
      if (!topic) {
        unmatched.push(raw)
        continue
      }
      const memories = db.getMemoriesByTopics(args.projectId, [key], memoryLimit)
      clusters.push({
        topic: key,
        depth: deriveDepth(topic.mentionCount),
        mentionCount: topic.mentionCount,
        memories,
      })
    }

    // FTS fallback if no topic matched — per-keyword union in caller order.
    // queryMemories now OR-joins its own terms, so a single combined call would
    // also return matches; the loop is kept because it preserves each keyword's
    // own ranking instead of letting one global BM25 sort reorder everything.
    // This is keyword *priority*, not fair coverage: the aggregate limit can be
    // exhausted by the first keyword alone, leaving later keywords unqueried.
    let fallback: Memory[] | null = null
    if (clusters.length === 0 && args.keywords.length > 0) {
      const seen = new Set<number>()
      const aggregated: Memory[] = []
      for (const kw of args.keywords) {
        if (aggregated.length >= memoryLimit) break
        const results = db.queryMemories(kw, memoryLimit, args.projectId)
        for (const m of results) {
          if (aggregated.length >= memoryLimit) break
          if (!seen.has(m.id)) {
            seen.add(m.id)
            aggregated.push(m)
          }
        }
      }
      fallback = aggregated
    }

    const { text, emittedIds } = formatContextResult(
      clusters,
      unmatched,
      fallback,
      args.keywords,
      args.maxTokens,
    )
    // Phase 4c: touch only memories that actually reached the caller.
    // MemoryService.touch dedupes internally.
    memoryService.touch(emittedIds, 'recall_context')
    return textResult(text)
  } catch (err) {
    return textError('Error building context', err)
  }
}

export function recallSaveHandler(
  db: Database,
  args: {
    content: string
    type: MemoryType
    sessionId?: string | null
    messageId?: string | null
    confidence?: number
    projectId?: string | null
    key?: string
    origin?: MemoryOrigin
  },
): McpTextResult {
  try {
    // Q1 (2026-09-11): a citation is stored only if this session really holds
    // that message. The model is a small one copying a 36-char hex string out
    // of a 200KB transcript, so the failure to design against is not refusal
    // but a plausible-looking wrong value — `message_id` reads as evidence,
    // and evidence that can be invented is worse than an empty column.
    //
    // Verification failure drops the citation and keeps the memory: provenance
    // is additive, never a gate on content. The note back to the caller says
    // so explicitly, because an extraction run has a hard turn budget
    // (--max-turns 5) and a retry loop would cost saves it has not made yet.
    let messageId: string | null = null
    let provenanceNote = ''
    const citedMessageId = normaliseMessageUuid(args.messageId)
    if (citedMessageId !== null) {
      if (db.hasMessageUuid(citedMessageId, args.sessionId ?? null)) {
        messageId = citedMessageId
      } else {
        // Where this trace actually lands (measured 2026-09-11): NOT in the
        // extraction wrapper's extract.log.jsonl. Claude Code does not forward
        // an MCP server's stderr to its own — it captures it into a per-project
        // MCP log, on macOS ~/Library/Caches/claude-cli-nodejs/<projectId>/
        // mcp-logs-ccrecall/<ts>.jsonl, one entry per line prefixed
        // `Server stderr:`. Measured against the banner every launch prints:
        // 0 of 590 wrapper runs captured it, while the MCP log holds it every
        // time. Look in the wrong file and a dropped citation reads as
        // byte-identical to a model that never cited anything — the same
        // silent-miss shape #75 took months to notice.
        console.warn(
          '[recall_save] messageId failed verification (unknown uuid, or a message ' +
          'from a different session) — provenance dropped, memory saved',
        )
        provenanceNote =
          ' — the supplied messageId is not a message of this session and was dropped; ' +
          'the memory itself is saved, so do not retry'
      }
    }

    const id = db.saveMemory({
      sessionId: args.sessionId ?? null,
      messageId,
      content: args.content,
      type: args.type,
      confidence: args.confidence ?? 1,
      projectId: args.projectId ?? null,
      key: args.key ?? null,
      origin: args.origin,
    })

    // Auto topic extraction — Phase 3 Tier 0 needs memory_topics to exist.
    // Resolve projectId the same way saveMemory does (session-backed →
    // sessions.project_id; manual → caller-supplied) to stay in sync.
    const topicKeys = extractTopicsFromContent(args.content)
    // No topics still has to be written when this save replaced a keyed memory:
    // the row keeps its id, so the old text's topics would stay attached to it.
    // Read the row back first, because saveMemory returns the same id when it
    // refuses to let an extraction replace what the user wrote.
    const replacedText = () => !!args.key && db
      .getMemoriesByKey(args.key, args.projectId ?? '', Number.MAX_SAFE_INTEGER)
      .some(m => m.id === id && m.content === args.content)
    if (topicKeys.length > 0 || replacedText()) {
      let resolvedProjectId: string | null = args.projectId ?? null
      if (args.sessionId) {
        const sess = db.getSessionById(args.sessionId)
        if (sess) resolvedProjectId = sess.projectId
      }
      const topicProjectId = resolvedProjectId ?? ''
      try {
        db.saveMemoryTopics(id, topicProjectId, topicKeys)
        if (topicProjectId) {
          db.rebuildKnowledgeMap(topicProjectId)
        }
      } catch (err) {
        console.warn('[recall_save] topic extraction failed:', err instanceof Error ? err.message : String(err))
      }
    }

    return textResult(`Saved memory #${id} (type: ${args.type})${provenanceNote}`)
  } catch (err) {
    return textError('Error saving memory', err)
  }
}

export function registerTools(server: McpServer, db: Database): void {
  const memoryService = new MemoryService(db)
  server.registerTool(
    'recall_query',
    {
      title: 'Query ccRecall Memories',
      description: [
        'Search ccRecall memories by keyword (FTS5 full-text search).',
        '',
        'ccRecall is a user-scoped memory store. It complements the curated',
        'MEMORY.md index that loads at session start: MEMORY.md carries a',
        'small hand-picked set; ccRecall carries the rest — decisions,',
        'discoveries, patterns, and corrections from past sessions.',
        '',
        'SCOPE — read this before interpreting an empty result:',
        'Results are restricted to the CURRENT project. This is a hard filter,',
        'not a ranking preference: memories from your other projects are not in',
        'the result set at all. "No memories found" therefore means "nothing in',
        'this project", NOT "this knowledge does not exist". A principle learned',
        'in another project will never appear here, however relevant it is.',
        '',
        'EXCEPTION — reading one memory in full: when injected context shows',
        '`[key: some-slug]`, pass that key alone as the query. It returns all',
        'that is stored instead of an excerpt, from whichever project holds it.',
        'Old memories may be marked "compressed": only a short summary is left,',
        'so do not treat it as the complete reasoning.',
        '',
        'USE THIS WHEN:',
        '- The user references past work ("what did we decide", "last time",',
        '  "didn\'t we fix that") and you need the detail behind it',
        '- Continuing a topic across sessions — search for context the',
        '  curated index does not carry',
        '- Verifying a remembered fact before acting on it',
        '- You want a specific keyword match (use recall_context for theme',
        '  exploration with depth signals)',
        '',
        'ALSO USE THIS WHEN NOBODY ASKED — the cases above all require someone',
        'to bring up the past, which is exactly when a forgotten constraint',
        'does NOT get mentioned:',
        '- Before committing to an architectural pattern, a new dependency, or',
        '  a security boundary — check whether a past decision constrains it',
        '- Before concluding "X does not work" or "we should do Y instead"',
        '',
        'HOW TO PHRASE THE QUERY:',
        '- Give MORE terms rather than fewer. Terms are OR-joined, so extra',
        '  terms widen recall rather than narrowing it, and BM25 ranks by how',
        '  many terms a document matches — a broad query beats a narrow one.',
        '- Do not type AND / OR / NEAR yourself. Every term is quoted as a',
        '  literal to block operator injection, so an operator you type is',
        '  just one more meaningless search word.',
        '- Each term needs 3+ characters. The trigram tokenizer cannot index',
        '  anything shorter, in ANY language — `UI` and `DB` fail exactly as',
        '  `記憶` does. CJK is not excluded: 3-character terms match fine.',
        '  (An all-short query falls back to a substring scan that ANDs the',
        '  terms, so keep those queries to one or two terms.)',
        '- Prefer English technical terms — memory content is predominantly',
        '  English, so an English query simply has more to match.',
        '- Search the GENERAL name of a pattern, not this project\'s own names.',
        '  Project nouns pull local results to the top and bury the rest.',
        '',
        'Returns: formatted list of matching memories with type and confidence.',
      ].join('\n'),
      inputSchema: recallQueryInput,
      // Phase 4c touch mutates access_count / last_accessed, so this tool is no
      // longer read-only or idempotent. Mislabelling would let MCP hosts retry
      // or cache under the wrong assumption and silently skew recall ranking.
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async (args) => recallQueryHandler(db, memoryService, args),
  )

  server.registerTool(
    'recall_context',
    {
      title: 'Get Topic-Clustered Memories',
      description: [
        'Retrieve memories clustered by topic (uses knowledge_map, not plain FTS).',
        '',
        'Topic-aware retrieval: groups memories by knowledge_map topic and',
        'surfaces mention count + knowledge depth tier. Use when exploring a',
        'theme rather than searching for a specific keyword.',
        '',
        'USE THIS WHEN:',
        '- Starting work on a topic and you want everything ccRecall knows',
        '- User asks "what do we know about X"',
        '- You want memories grouped by theme with depth signals (mention',
        '  counts, depth tier) that flat search does not carry',
        '',
        'vs recall_query:',
        '- recall_query: raw FTS, flat list — when you have specific keywords',
        '- recall_context: topic-aware, grouped, shows mention count + depth —',
        '  when exploring a theme',
        '',
        'Returns: markdown with memory clusters by topic, plus FTS fallback if no topic match.',
      ].join('\n'),
      inputSchema: recallContextInput,
      // Phase 4c touch mutates access_count / last_accessed per surfaced memory
      // (with cross-cluster dedup), so this tool is no longer read-only or
      // idempotent — same reasoning as recall_query above.
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async (args) => recallContextHandler(db, memoryService, args),
  )

  server.registerTool(
    'recall_save',
    {
      title: 'Save Memory to ccRecall',
      description: [
        'Save durable project knowledge to ccRecall — the primary write path',
        'for long-term memory that should outlive a session.',
        '',
        'WHEN TO SAVE:',
        '- A decision is finalized with rationale ("we chose X because Y")',
        '- A non-obvious root cause or debugging breakthrough is found',
        '- A user preference or convention is established',
        '- A recurring pattern or workflow template emerges',
        '- A correction invalidates prior knowledge',
        '- A tool quirk, environment gotcha, or integration detail is discovered',
        '',
        'COLD START: if recall_query returns empty or insufficient results,',
        'this session is likely producing knowledge worth saving. Consider',
        'saving valuable findings before the session ends.',
        '',
        'WRITING GOOD MEMORIES — each memory must be self-contained:',
        '- Include the WHY, not just the WHAT ("chose SQLite because zero',
        '  external deps" not "chose SQLite")',
        '- Use concrete details: file paths, command names, version numbers',
        '- Avoid pronouns and references to "this session" or "the current',
        '  discussion" — a future reader has no context',
        '- One focused fact per memory; split compound findings',
        '',
        'Set projectId to scope the memory to the current project.',
        'Omit projectId for knowledge reusable across all projects.',
        'Assign a stable key slug for dedup — same key updates the existing memory.',
        '',
        // Keep in sync with README.md + README_ZH.md "Memory types" section
        'Types:',
        '- decision: explicit choice with rationale',
        '- discovery: non-obvious finding',
        '- preference: user style or convention',
        '- pattern: recurring workflow or code template',
        '- feedback: user correction on past work',
        '- query: ephemeral session prompt (auto-harvest only — do not use manually)',
        '',
        'Returns: memory ID and type confirmation.',
      ].join('\n'),
      inputSchema: recallSaveInput,
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async (args) => recallSaveHandler(db, args),
  )
}
