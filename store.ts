/** Where the connector keeps pairings: one file only the person can read (~/.config/sprawniej-connector). */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { State, Store } from './pairings.ts'

const EMPTY = (): State => ({ browsers: [] })
/** a lock older than this was left by a program that stopped halfway */
const STALE = 10_000
/** what a save writes before it moves it in place */
const TEMP = /^browsers\.json\.[0-9a-f]+$/

function valid(v: unknown): v is State {
  const s = v as State
  return !!s && typeof s === 'object' && Array.isArray(s.browsers) && s.browsers.every((p) => p && typeof p.id === 'string' && typeof p.key === 'string' && typeof p.login === 'string')
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export interface FileStore extends Store {
  /** disconnect every browser: the file and anything half written */
  clear: () => void
  /** why this folder can't be trusted with secrets, or null */
  problem: () => string | null
}

/** `uid`: who runs this (tests pretend to be someone else); null on Windows, where folders work differently */
export function fileStore(dir: string, o: { uid?: () => number | null } = {}): FileStore {
  const file = join(dir, 'browsers.json')
  const lock = join(dir, 'lock')
  const uid = o.uid ?? (() => (process.getuid ? process.getuid() : null))

  /** a file from an older version, or one copied in, may be readable by others */
  const tighten = () => {
    try {
      if (lstatSync(dir).isDirectory()) chmodSync(dir, 0o700)
      if (lstatSync(file).isFile()) chmodSync(file, 0o600)
    } catch {
      /* not there yet */
    }
  }

  function problem(): string | null {
    const me = uid()
    for (const [path, folder] of [
      [dir, true],
      [file, false],
    ] as const) {
      let s
      try {
        s = lstatSync(path)
      } catch {
        continue
      }
      if (s.isSymbolicLink() || (folder ? !s.isDirectory() : !s.isFile())) return `${path} is a link or something unexpected. Remove it, then start again.`
      if (me !== null && (s.uid !== me || s.mode & 0o077)) return `${path} belongs to someone else, or others can open it. Remove it, then start again.`
    }
    return null
  }

  /** one program at a time changes the file: a folder made only if it isn't there is the lock */
  function locked<T>(fn: () => T): T {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    tighten()
    const bad = problem()
    if (bad) throw new Error(bad)
    for (let waited = 0; ; waited += 5) {
      try {
        mkdirSync(lock, { mode: 0o700 })
        break
      } catch (e) {
        if ((e as { code?: string }).code !== 'EEXIST') throw e
        let age = 0
        try {
          age = Date.now() - statSync(lock).mtimeMs
        } catch {
          continue
        }
        if (age > STALE || waited > 2 * STALE) rmSync(lock, { recursive: true, force: true })
        else pause(5)
      }
    }
    try {
      // holding the lock, anything half written is from a program that stopped: it holds secrets too
      for (const f of readdirSync(dir)) if (TEMP.test(f)) rmSync(join(dir, f), { force: true })
      return fn()
    } finally {
      try {
        rmdirSync(lock)
      } catch {
        /* taken over as stale */
      }
    }
  }

  return {
    problem: () => {
      tighten()
      return problem()
    },
    load: () => {
      tighten()
      if (problem()) return EMPTY()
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
      tighten()
      const bad = problem()
      if (bad) throw new Error(bad)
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
    lock: locked,
    clear: () => {
      if (!existsSync(dir)) return
      locked(() => rmSync(file, { force: true }))
    },
  }
}
