/**
 * Which browsers may use the connector. A browser is let in once, with a short-lived code from the link the connector
 * opens, and gets a long random secret of its own that its requests are sealed with (protocol.ts). Both are kept in one
 * file only the person can read, so `gh sprawniej forget` ends them even while the connector runs.
 */
import { createHash, randomBytes } from 'node:crypto'
import { newShortCode, readShortCode } from './protocol.ts'

export interface Pairing {
  /** keyId of the secret */
  id: string
  /** the secret, to open requests with */
  key: string
  /** the GitHub account it was connected as: it stays this one even when `gh auth switch` picks another */
  login: string
  /** the page it was connected from */
  origin: string
  at: string
  /** last used (to the hour); a pairing unused for EXPIRES is forgotten */
  used: string
}

export interface State {
  browsers: Pairing[]
  /** the one code that can connect a browser now, and the account it connects as */
  code?: {
    hash: string
    login: string
    until: number
    /** the short code shown next to the link, to type in instead; gone after SHORT_MISSES wrong tries */
    short?: { hash: string; misses: number }
  }
  /** the hash of the last code used, so the program that made it knows a browser connected */
  usedCode?: string
}

export interface Store {
  load: () => State
  save: (s: State) => void
  /** runs `fn` while no other program changes the file (the connector and `gh sprawniej forget` may run at once) */
  lock?: <T>(fn: () => T) => T
}

export const CODE_LASTS = 10 * 60_000
/** wrong tries before the short code stops working (the link's code goes on) */
export const SHORT_MISSES = 10
export const EXPIRES = 30 * 24 * 60 * 60_000

/** the same as keyId in protocol.ts, without waiting */
const idOf = (secret: string) => createHash('sha256').update(`sprawniej-pairing\n${secret}`).digest('hex').slice(0, 32)
const hashOf = (code: string) => createHash('sha256').update(code).digest('hex')
const shortHashOf = (code: string) => createHash('sha256').update(`sprawniej-short\n${code}`).digest('hex')
const HOUR = 60 * 60_000

export class Pairings {
  private store: Store
  private now: () => number

  constructor(store: Store, now: () => number = Date.now) {
    this.store = store
    this.now = now
  }

  private locked<T>(fn: () => T): T {
    return this.store.lock ? this.store.lock(fn) : fn()
  }

  /** the file, without browsers that weren't used for too long */
  private state(): State {
    const s = this.store.load()
    const live = s.browsers.filter((p) => this.now() - Date.parse(p.used) < EXPIRES)
    if (live.length === s.browsers.length) return s
    const kept = { ...s, browsers: live }
    this.store.save(kept)
    return kept
  }

  get count(): number {
    return this.locked(() => this.state().browsers.length)
  }

  /** a new code that connects a browser as `login`; the one before stops working */
  newCode(login: string): string {
    return this.newCodes(login).code
  }

  /** the link's code and a short one to type in instead; either connects a browser as `login`, once */
  newCodes(login: string): { code: string; short: string } {
    const code = randomBytes(16).toString('base64url')
    const short = newShortCode()
    this.locked(() =>
      this.store.save({ ...this.state(), code: { hash: hashOf(code), login, until: this.now() + CODE_LASTS, short: { hash: shortHashOf(short), misses: 0 } } }),
    )
    return { code, short }
  }

  /**
   * No code works any more (the connector started again: a link made before may have been seen by someone else).
   * With `code`: only that one, if it is still the one.
   */
  dropCode(code?: string): void {
    this.locked(() => {
      const s = this.state()
      if (s.code && (code === undefined || s.code.hash === hashOf(code))) this.store.save({ ...s, code: undefined })
    })
  }

  /** a code made here: still waiting for a browser, used by one, or gone (too old, replaced or forgotten) */
  codeState(code: string): 'waiting' | 'used' | 'gone' {
    return this.locked(() => {
      const s = this.state()
      const h = hashOf(code)
      if (s.usedCode === h) return 'used'
      return s.code?.hash === h && this.now() <= s.code.until ? 'waiting' : 'gone'
    })
  }

  /**
   * The account this code (the link's, or the short one as typed) connects, or null. It works once, for both.
   * Wrong tries don't end the link's code: it is far too long to guess, and a limit would only let anything on this
   * computer stop people from connecting. They end the short one after SHORT_MISSES, as it could be guessed.
   */
  useCode(code: string): string | null {
    return this.locked(() => {
      const s = this.state()
      const c = s.code
      if (!c || this.now() > c.until) return null
      const typed = readShortCode(code)
      if (hashOf(code) === c.hash || (typed && c.short && shortHashOf(typed) === c.short.hash)) {
        this.store.save({ browsers: s.browsers, usedCode: c.hash })
        return c.login
      }
      if (c.short) {
        const misses = c.short.misses + 1
        this.store.save({ ...s, code: { ...c, short: misses >= SHORT_MISSES ? undefined : { ...c.short, misses } } })
      }
      return null
    })
  }

  /** let a browser in; returns its secret */
  add(login: string, origin: string): string {
    const secret = randomBytes(32).toString('base64url')
    const at = new Date(this.now()).toISOString()
    this.locked(() => {
      const s = this.state()
      this.store.save({ ...s, browsers: [...s.browsers, { id: idOf(secret), key: secret, login, origin, at, used: at }] })
    })
    return secret
  }

  find(id: string, origin: string): Pairing | undefined {
    return this.locked(() => this.state().browsers.find((p) => p.id === id && p.origin === origin))
  }

  /** note that it was used, so it doesn't expire */
  touch(id: string): void {
    this.locked(() => {
      const s = this.state()
      const p = s.browsers.find((x) => x.id === id)
      if (!p || this.now() - Date.parse(p.used) < HOUR) return
      const used = new Date(this.now()).toISOString()
      this.store.save({ ...s, browsers: s.browsers.map((x) => (x.id === id ? { ...x, used } : x)) })
    })
  }

  remove(id: string): void {
    this.locked(() => {
      const s = this.state()
      this.store.save({ ...s, browsers: s.browsers.filter((p) => p.id !== id) })
    })
  }
}
