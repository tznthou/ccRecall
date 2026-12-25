// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.join(__dirname, '..')

describe('npm package contents', () => {
  it('ships no script or hook that imports a file the package leaves out', () => {
    // pnpm, because publish.yml releases with it. --dry-run writes no tarball.
    const r = spawnSync('pnpm', ['pack', '--dry-run', '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(r.status, r.stderr).toBe(0)
    const { files } = JSON.parse(r.stdout) as { files: Array<{ path: string }> }
    const packed = new Set(files.map(f => f.path))

    let checked = 0
    const broken: string[] = []
    for (const file of packed) {
      if (!/^(scripts|hooks)\/.*\.[cm]?[jt]s$/.test(file)) continue
      const source = readFileSync(path.join(REPO_ROOT, file), 'utf8')
      for (const [, target] of source.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
        checked++
        const resolved = path.posix.join(path.posix.dirname(file), target)
        if (!packed.has(resolved)) broken.push(`${file} imports ${target}`)
      }
    }

    // The hooks import ./lib/*, so zero means the search itself broke.
    expect(checked).toBeGreaterThan(0)
    expect(broken).toEqual([])
  }, 40_000)
})
