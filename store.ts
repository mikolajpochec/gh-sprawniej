/** Where the connector keeps pairings: one file only the person can read (~/.config/sprawniej-connector). */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { State, Store } from './pairings.ts'

const EMPTY = (): State => ({ browsers: [] })

function valid(v: unknown): v is State {
  const s = v as State
  return !!s && typeof s === 'object' && Array.isArray(s.browsers) && s.browsers.every((p) => p && typeof p.id === 'string' && typeof p.key === 'string' && typeof p.login === 'string')
}

export function fileStore(dir: string): Store & { clear: () => void } {
  const file = join(dir, 'browsers.json')
  /** a file from an older version, or one copied in, may be readable by others */
  const tighten = () => {
    try {
      chmodSync(dir, 0o700)
      if (existsSync(file)) chmodSync(file, 0o600)
    } catch {
      /* not there yet */
    }
  }
  return {
    load: () => {
      tighten()
      try {
        const v: unknown = JSON.parse(readFileSync(file, 'utf8'))
        // nothing there, a file from an older version or a damaged one: browsers connect again
        return valid(v) ? v : EMPTY()
      } catch {
        return EMPTY()
      }
    },
    save: (s) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      chmodSync(dir, 0o700)
      // a name nobody could have planted a link at, created new ("wx"), then moved over the old file
      const temp = `${file}.${randomBytes(8).toString('hex')}`
      try {
        writeFileSync(temp, JSON.stringify(s, null, 2), { mode: 0o600, flag: 'wx' })
        renameSync(temp, file)
      } catch (e) {
        rmSync(temp, { force: true })
        throw e
      }
    },
    // also what a crash left half written: it holds secrets too
    clear: () => {
      for (const f of existsSync(dir) ? readdirSync(dir) : []) if (f === 'browsers.json' || /^browsers\.json\.[0-9a-f]+$/.test(f)) rmSync(join(dir, f), { force: true })
    },
  }
}
