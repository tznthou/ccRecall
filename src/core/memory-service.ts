// SPDX-License-Identifier: Apache-2.0
import type { Database, MemorySnapshot } from './database.js'
import type { InjectionSource } from './types.js'
import { scrubErrorMessage } from './log-safe.js'

/**
 * Phase 4b: thin abstraction on top of Database for memory lifecycle operations
 * (touch / delete / update-content). Centralises policy so HTTP routes, MCP
 * tools, hooks and background maintenance all share the same semantics.
 *
 * Deliberately narrow: it only carries out the writes. Which memories to compress
 * or delete is decided in compression.ts, and when is decided in
 * maintenance-coordinator.ts.
 */
export class MemoryService {
  constructor(private readonly db: Database) {}

  /**
   * Increment access_count, stamp last_accessed, and log to injection_log.
   * Dedupes automatically so the same memory surfaced in multiple topic
   * clusters is only counted once per request.
   *
   * Fire-and-forget: swallows errors and logs to stderr so query latency is
   * never affected by touch failures.
   */
  touch(ids: number[], source: InjectionSource, sessionId?: string | null): void {
    const unique = Array.from(new Set(ids))
    if (unique.length === 0) return
    try {
      this.db.touchMemory(unique)
      this.db.logInjection(unique.map(id => ({ memoryId: id, source, sessionId })))
    } catch (err) {
      console.warn('[memory-service] touch failed:', scrubErrorMessage(err))
    }
  }

  /** Delete a memory by id. Returns true if a row was deleted. With `expected`,
   *  a row that changed since it was read is left alone. */
  delete(id: number, expected?: MemorySnapshot): boolean {
    return this.db.deleteMemory(id, expected)
  }

  /**
   * Rewrite memory.content and stamp compression metadata atomically. Used by
   * the compression pipeline in Phase 4d. With `expected`, a row that changed
   * since it was read is left alone and the result is false.
   */
  updateContent(id: number, content: string, level: number, expected?: MemorySnapshot): boolean {
    return this.db.updateMemoryContent(id, content, level, new Date().toISOString(), expected)
  }
}
