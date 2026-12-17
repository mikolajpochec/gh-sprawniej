/** Where the connector keeps pairings: one file only the person can read (~/.config/sprawniej-connector). */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { State, Store } from './pairings.ts'

const EMPTY = (): State => ({ browsers: [] })
/** a lock with nobody named in it yet, older than this, was left by a program that stopped halfway */
const STALE = 10_000
/** no change takes this long: a lock this old is left over, whoever it names (their number may be someone else's by now) */
const ANCIENT = 10 * 60_000

/** is the program with this number still running? */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // there, but someone else's
    return (e as { code?: string }).code === 'EPERM'
  }
}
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

/**
 * `uid`: who runs this (tests pretend to be someone else); null on Windows, where folders work differently.
 * `wait`: how long to wait for another program's lock before giving up.
 */
export function fileStore(dir: string, o: { uid?: () => number | null; wait?: number } = {}): FileStore {
  const file = join(dir, 'browsers.json')
  const lock = join(dir, 'lock')
  const owner = join(lock, 'owner')
  /** held for the moment a left over lock is taken away, so two programs can't both take it */
  const takeover = join(dir, 'lock.takeover')
  const wait = o.wait ?? 5000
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

  /** whether the lock is left over: its holder (`<pid> <token>`) has ended, or nobody was named in it for too long */
  function leftOver(): boolean {
    let age: number
    try {
      age = Date.now() - statSync(lock).mtimeMs
    } catch {
      return false
    }
    let held: string
    try {
      held = readFileSync(owner, 'utf8')
    } catch {
      // made, but nobody named in it yet
      return age > STALE
    }
    // the name file is there from the moment it is made, empty or half written until the write lands: the same as no
    // name yet, so a program in the middle of taking the lock isn't mistaken for one that stopped
    const named = /^([1-9]\d*) \S+$/.exec(held)
    if (!named) return age > STALE
    const pid = Number(named[1])
    return age > ANCIENT || !Number.isSafeInteger(pid) || !running(pid)
  }

  /** take a left over lock away, one program at a time and only if it is still left over then; true when it went */
  function takeOver(): boolean {
    try {
      mkdirSync(takeover, { mode: 0o700 })
    } catch {
      // a program that stopped right in here left it
      try {
        if (Date.now() - statSync(takeover).mtimeMs > STALE) rmSync(takeover, { recursive: true, force: true })
      } catch {
        /* gone already */
      }
      return false
    }
    try {
      if (!leftOver()) return false
      rmSync(lock, { recursive: true, force: true })
      return true
    } finally {
      rmSync(takeover, { recursive: true, force: true })
    }
  }

  /**
   * One program at a time changes the file. The lock is a folder (made only if it isn't there) naming its program;
   * it is taken over only once that program has ended, and each program lets go only of its own.
   */
  function locked<T>(fn: () => T): T {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    tighten()
    const bad = problem()
    if (bad) throw new Error(bad)
    const me = `${process.pid} ${randomBytes(8).toString('hex')}`
    for (let waited = 0; ; waited += 5) {
      try {
        mkdirSync(lock, { mode: 0o700 })
        writeFileSync(owner, me, { mode: 0o600, flag: 'wx' })
        break
      } catch (e) {
        const code = (e as { code?: string }).code
        // the folder went between making it and naming ourselves in it: try again
        if (code !== 'EEXIST' && code !== 'ENOENT') throw e
        if (code === 'EEXIST' && leftOver() && takeOver()) continue
        if (waited >= wait) throw new Error(`Another Sprawniej connector is busy with ${file}. Try again in a moment.`)
        pause(5)
      }
    }
    try {
      // holding the lock, anything half written is from a program that stopped: it holds secrets too
      for (const f of readdirSync(dir)) if (TEMP.test(f)) rmSync(join(dir, f), { force: true })
      return fn()
    } finally {
      try {
        if (readFileSync(owner, 'utf8') === me) rmSync(lock, { recursive: true, force: true })
      } catch {
        /* taken over meanwhile */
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
