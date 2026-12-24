// SPDX-License-Identifier: Apache-2.0

/** Gate thresholds for memory compression, read by both sides that apply them:
 *  Database.getCompressionCandidates() selects rows with them in SQL, and
 *  planTransition() in compression.ts checks each row again. Kept in a module
 *  that imports nothing, so either side can import it without a cycle.
 *
 *  Ages are inclusive (`>=`); the *_MAX values are exclusive (`<`). */
export const COMPRESSION_THRESHOLDS = {
  L1_AGE_DAYS: 7,
  L1_ACCESS_MAX: 2,
  L1_EFFECTIVE_CONFIDENCE_MAX: 0.5,
  L2_AGE_DAYS: 30,
  L2_ACCESS_MAX: 4,
  DELETE_AGE_DAYS: 60,
} as const
