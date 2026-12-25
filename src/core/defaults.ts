// SPDX-License-Identifier: Apache-2.0
import os from 'node:os'
import path from 'node:path'

/** HTTP port when CCRECALL_PORT is unset or unusable. The hooks and the shell
 *  wrapper ship as standalone files and carry their own copy. */
export const DEFAULT_PORT = 7749

/** The database to open: $CCRECALL_DB_PATH, else ~/.ccrecall/ccrecall.db.
 *  Resolved per call, not at module load, so a caller that moves $HOME is
 *  answered about the home it moved to. */
export function resolveDbPath(): string {
  return process.env.CCRECALL_DB_PATH ?? path.join(os.homedir(), '.ccrecall', 'ccrecall.db')
}
