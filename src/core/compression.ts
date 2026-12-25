// SPDX-License-Identifier: Apache-2.0
import type { Database, CompressionCandidate } from './database.js'
import type { MemoryService } from './memory-service.js'
import { COMPRESSION_THRESHOLDS } from './compression-thresholds.js'
import { scrubErrorMessage } from './log-safe.js'

/**
 * Phase 4d: mutable-memory compression pipeline.
 *
 * Stages a memory through three levels (L0 raw → L1 excerpt → L2 shorter excerpt)
 * based on age, access, and effective confidence gates. Each level is the start
 * of the memory's own `content`, cut to a character budget. The owning session's
 * `summary_text`/`intent_text` are never used: they describe the whole session,
 * so they would replace the knowledge the memory was saved for.
 *
 * Compression shortens `content`, which search and injection read. The text it
 * replaces at L0 → L1 stays in `original_content`, served only by key lookup
 * (Database.getMemoriesByKey). Auto-delete removes both.
 *
 * Auto-delete at L2 applies only to session-backed memories (`session_id IS NOT NULL`)
 * — a user's manual memory is treated as an explicit intent and capped at L2.
 */

// Gate thresholds are shared with the SQL in Database.getCompressionCandidates().
// Only the numbers are shared: the conditions are written in both places, so a
// change to a condition has to be made in both.
const {
  L1_AGE_DAYS,
  L1_ACCESS_MAX,
  L1_EFFECTIVE_CONFIDENCE_MAX,
  L2_AGE_DAYS,
  L2_ACCESS_MAX,
  DELETE_AGE_DAYS,
} = COMPRESSION_THRESHOLDS

// Syntactic truncation budgets (chars, not tokens — kept deliberately small so
// even multi-byte languages stay well under 1KB of storage per row).
const L1_TRUNCATE = 150
const L2_TRUNCATE = 80

/** Memories scanned per run when the caller does not say. */
export const DEFAULT_COMPRESSION_BATCH_SIZE = 50

export type CompressionAction =
  | { kind: 'skip'; reason: string }
  | { kind: 'compress'; toLevel: 1 | 2; newContent: string }
  | { kind: 'delete' }

export interface CompressionStats {
  scanned: number
  compressed: number
  deleted: number
  skipped: number
  errors: number
}

export interface CompressionOptions {
  batchSize?: number
}

/** Truncate to a character budget with a trailing ellipsis marker. Trims
 *  trailing whitespace before appending so the cut point does not look ragged. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return text.slice(0, maxChars).trimEnd() + '...'
}

export function planTransition(c: CompressionCandidate): CompressionAction {
  const level = c.compressionLevel
  if (level === 0) {
    if (
      c.ageDays >= L1_AGE_DAYS
      && c.accessCount < L1_ACCESS_MAX
      && c.effectiveConfidence < L1_EFFECTIVE_CONFIDENCE_MAX
    ) {
      return { kind: 'compress', toLevel: 1, newContent: truncate(c.content, L1_TRUNCATE) }
    }
    return { kind: 'skip', reason: 'L0 gates not met' }
  }
  if (level === 1) {
    if (c.ageDays >= L2_AGE_DAYS && c.accessCount < L2_ACCESS_MAX) {
      return { kind: 'compress', toLevel: 2, newContent: truncate(c.content, L2_TRUNCATE) }
    }
    return { kind: 'skip', reason: 'L1 gates not met' }
  }
  if (level === 2) {
    if (
      c.ageDays >= DELETE_AGE_DAYS
      && c.sessionId !== null
      && c.sessionExists
      && c.accessCount === 0
    ) {
      return { kind: 'delete' }
    }
    // Orphan (sessionId present but sessions row gone) is deliberately skipped —
    // the source JSONL is already lost, so auto-delete would erase the last
    // surviving copy. Lint surfaces orphans for the user to purge explicitly.
    return { kind: 'skip', reason: 'L2 gates not met' }
  }
  return { kind: 'skip', reason: `unknown compression_level=${level}` }
}

export class CompressionPipeline {
  constructor(
    private readonly db: Database,
    private readonly svc: MemoryService,
  ) {}

  /** Scan up to batchSize candidates (oldest-id first) and apply one transition
   *  per memory. Designed to be called repeatedly by MaintenanceCoordinator —
   *  advancing L0→L1→L2→delete across consecutive passes keeps any single tick
   *  bounded and avoids starving MCP queries under WAL. */
  runOnce(opts: CompressionOptions = {}): CompressionStats {
    const batchSize = opts.batchSize ?? DEFAULT_COMPRESSION_BATCH_SIZE
    const stats: CompressionStats = {
      scanned: 0, compressed: 0, deleted: 0, skipped: 0, errors: 0,
    }
    const candidates = this.db.getCompressionCandidates(batchSize)
    stats.scanned = candidates.length
    for (const c of candidates) {
      try {
        // An MCP server can save over a row after it was read here. Passing `c`
        // makes the write a no-op then, so new text is never replaced by a stub
        // of the old; the row is judged afresh on a later pass.
        const action = planTransition(c)
        if (action.kind === 'compress' && this.svc.updateContent(c.id, action.newContent, action.toLevel, c)) {
          stats.compressed++
        } else if (action.kind === 'delete' && this.svc.delete(c.id, c)) {
          stats.deleted++
        } else {
          stats.skipped++
        }
      } catch (err) {
        // Swallow and count — one corrupt row must not abort the whole batch.
        console.warn('[compression] error on memory', c.id, scrubErrorMessage(err))
        stats.errors++
      }
    }
    return stats
  }
}
