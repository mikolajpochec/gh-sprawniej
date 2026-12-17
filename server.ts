/** The connector's answers to the Sprawniej page: who may ask, and passing requests on to GitHub with gh's key. */
import type { Pairings } from './pairings.ts'
import { answerMac, CONNECTOR_HEADER, helloMac, keyId, newNonce, PROOF_HEADER, readHello, readSignature, requestMac, sameMac, SENT_HEADERS, sessionKey, SIGNED_HEADERS, WINDOW } from './protocol.ts'
import { allow, type Check } from './rules.ts'

export interface Gh {
  /** the account gh uses now; throws when gh is signed out */
  login: () => Promise<string>
  /** that account's key; `fresh` = ask gh again instead of remembering. Throws when gh doesn't have it any more */
  token: (login: string, fresh?: boolean) => Promise<string>
}

export interface Options {
  port: number
  /** the pages that may ask, e.g. https://mikolajpochec.github.io */
  origins: string[]
  pairings: Pairings
  gh: Gh
  /** where requests go; only tests change it */
  upstream?: string
  /** a browser was connected (the terminal says so) */
  onPair?: (login: string) => void
}

/** request headers passed on to GitHub: only these, and they are signed */
const SENT = SENT_HEADERS
/** GitHub's answer: the headers the page reads (src/github/api.ts) */
const SHOWN = SIGNED_HEADERS.filter((h) => h !== CONNECTOR_HEADER.toLowerCase())

const TIMEOUT = 60_000
/** a workspace stays known for this long, so a save doesn't ask GitHub again */
const KNOWN = 10 * 60_000

type Refusal = 'not-paired' | 'hello' | 'gh-signed-out' | 'refused' | 'unreachable'
const STATUS: Record<Refusal, number> = { 'not-paired': 401, hello: 409, 'gh-signed-out': 401, refused: 403, unreachable: 502 }

const text = new TextEncoder()

/**
 * GitHub's short-lived clone key would let the page copy a repository from anywhere: taken out wherever it is,
 * whatever the answer says it is. An answer that names it and can't be read is not passed on (null).
 */
export function withoutCloneKey(body: Uint8Array): Uint8Array | null {
  const raw = new TextDecoder().decode(body)
  if (!raw.includes('temp_clone_token')) return body
  const drop = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(drop)
    else if (v && typeof v === 'object') {
      delete (v as Record<string, unknown>).temp_clone_token
      Object.values(v).forEach(drop)
    }
  }
  try {
    const data: unknown = JSON.parse(raw)
    drop(data)
    const out = JSON.stringify(data)
    return out.includes('temp_clone_token') ? null : text.encode(out)
  } catch {
    return null
  }
}

export function connector(o: Options): (req: Request) => Promise<Response> {
  const upstream = o.upstream ?? 'https://api.github.com'
  const hosts = [`127.0.0.1:${o.port}`, `localhost:${o.port}`]
  /** this start of the connector: signatures made for another one are worthless */
  const boot = newNonce()
  const sessions = new Map<string, Promise<string>>()
  const session = (id: string, secret: string) => {
    let k = sessions.get(id)
    if (!k) sessions.set(id, (k = sessionKey(secret, boot)))
    return k
  }
  /** signatures already used, until they're too old to be used anyway */
  const used = new Map<string, number>()
  const workspaces = new Map<string, number>()

  /** GitHub, with `key`. A workspace that moved answers with its new address: followed by hand, so the key never leaves GitHub */
  async function github(key: string, method: string, path: string, body?: string, from?: Headers): Promise<Response> {
    const headers = new Headers({ Authorization: `Bearer ${key}`, 'User-Agent': 'sprawniej-connector', Accept: 'application/vnd.github+json' })
    for (const h of SENT) if (from?.has(h)) headers.set(h, from.get(h)!)
    let to = upstream + path
    for (let hops = 0; hops < 4; hops++) {
      const res = await fetch(to, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) })
      const next = [301, 302, 307, 308].includes(res.status) ? res.headers.get('location') : null
      if (!next) return res
      to = new URL(next, to).href
      if (new URL(to).origin !== new URL(upstream).origin) break
    }
    throw new Error('GitHub sent us somewhere else.')
  }

  /** true = fine, false = refused, 401 = GitHub doesn't take the key */
  async function check(c: Check, key: string): Promise<boolean | 401> {
    const get = async (path: string) => {
      const res = await github(key, 'GET', path)
      if (res.status === 401) throw 401
      return res
    }
    const empty = async (repo: string) => (await get(`/repos/${repo}/commits?per_page=1`)).status === 409
    const isWorkspace = async (repo: string) => {
      const k = repo.toLowerCase()
      if ((workspaces.get(k) ?? 0) > Date.now()) return true
      const res = await get(`/repos/${repo}/contents/sprawniej.json`)
      if (res.status !== 200) return false
      workspaces.set(k, Date.now() + KNOWN)
      return true
    }
    try {
      switch (c.kind) {
        case 'workspace':
          return await isWorkspace(c.repo)
        case 'readable':
          return (await isWorkspace(c.repo)) || (await empty(c.repo))
        case 'empty':
          return await empty(c.repo)
        case 'clean': {
          const commit = await get(`/repos/${c.repo}/git/commits/${c.sha}`)
          if (!commit.ok) return false
          const tree = ((await commit.json()) as { tree?: { sha?: string } }).tree?.sha
          if (!tree || !/^[0-9a-f]{40}$/.test(tree)) return false
          const top = await get(`/repos/${c.repo}/git/trees/${tree}`)
          if (!top.ok) return false
          const listed = (await top.json()) as { tree?: { path?: string }[]; truncated?: boolean }
          // a listing cut short could hide it
          return Array.isArray(listed.tree) && listed.truncated === false && !listed.tree.some((e) => String(e.path).toLowerCase() === '.github')
        }
      }
    } catch (e) {
      if (e === 401) return 401
      throw e
    }
  }

  return async (req) => {
    const origin = req.headers.get('origin') ?? ''
    // only Sprawniej's own page, and only by this computer's own address (a web address can be pointed at 127.0.0.1)
    if (!o.origins.includes(origin) || !hosts.includes(req.headers.get('host') ?? '')) return new Response('Only the Sprawniej page can use this.\n', { status: 403 })

    const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Expose-Headers': [CONNECTOR_HEADER, PROOF_HEADER, ...SHOWN].join(', ') }
    /** a refusal nobody signs: the page only ever reads it as "connect again" */
    const unsigned = (why: Refusal, message: string) => Response.json({ message }, { status: STATUS[why], headers: { ...cors, [CONNECTOR_HEADER]: why } })

    if (req.method === 'OPTIONS')
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE', 'Access-Control-Allow-Headers': [CONNECTOR_HEADER, ...SENT].join(', '), 'Access-Control-Max-Age': '7200' },
      })

    const url = new URL(req.url)
    if (req.method === 'POST' && url.pathname === '/pair') {
      const sent: unknown = await req.json().catch(() => null)
      const code = sent && typeof sent === 'object' ? (sent as { code?: unknown }).code : undefined
      const login = typeof code === 'string' ? o.pairings.useCode(code) : null
      if (!login) return unsigned('not-paired', 'This link was used already, or it is too old.')
      // in at once, before anything else can happen (`gh sprawniej forget` meanwhile takes it out again)
      const secret = o.pairings.add(login, origin)
      try {
        await o.gh.token(login, true)
      } catch {
        o.pairings.remove(await keyId(secret))
        return unsigned('gh-signed-out', `The GitHub CLI is signed out of @${login}.`)
      }
      o.onPair?.(login)
      return Response.json({ login, secret }, { headers: cors })
    }

    if (req.method === 'POST' && url.pathname === '/hello') {
      // which start of the connector this is, signed with the browser's secret: the page sends nothing else before
      const h = readHello(req.headers.get(CONNECTOR_HEADER) ?? '')
      const known = h ? o.pairings.find(h.id, origin) : undefined
      if (!h || !known) return unsigned('not-paired', 'This browser isn’t connected.')
      return Response.json({ boot }, { headers: { ...cors, [PROOF_HEADER]: await helloMac(known.key, h.nonce, boot) } })
    }

    // everything else is signed for this start of the connector, for this request only
    const sig = readSignature(req.headers.get(CONNECTOR_HEADER) ?? '')
    const who = sig ? o.pairings.find(sig.id, origin) : undefined
    if (!sig || !who) return unsigned('not-paired', 'This browser isn’t connected.')
    // read only for a browser it knows
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text()
    const signing = await session(who.id, who.key)
    const good = sameMac(sig.mac, await requestMac(signing, sig.at, sig.nonce, { method: req.method, path: url.pathname + url.search, body, headers: req.headers }))
    // checked and noted in one step, with no waiting in between, so two copies can't both get in
    const now = Date.now()
    for (const [k, until] of used) if (until < now) used.delete(k)
    const once = `${sig.id}.${sig.nonce}`
    // signed for an earlier start, too old, or used already: the page signs it again after a new hello
    if (!good || Math.abs(now - sig.at) > WINDOW || used.has(once)) return unsigned('hello', 'Say hello again.')
    used.set(once, sig.at + 2 * WINDOW)
    o.pairings.touch(who.id)

    /** every answer from here is signed, so the page knows it came from here */
    const signed = async (status: number, headers: Headers, payload: Uint8Array | null) => {
      // Bun would add a type after signing; the page must see what was signed
      if (payload?.length && !headers.has('content-type')) headers.set('content-type', 'application/octet-stream')
      headers.set(PROOF_HEADER, await answerMac(signing, sig.nonce, status, headers, payload ?? new Uint8Array()))
      return new Response(payload, { status, headers })
    }
    const no = (why: Refusal, message: string) => signed(STATUS[why], new Headers({ ...cors, 'content-type': 'application/json', [CONNECTOR_HEADER]: why }), text.encode(JSON.stringify({ message })))

    if (req.method === 'POST' && url.pathname === '/unpair') {
      o.pairings.remove(who.id)
      return signed(204, new Headers(cors), null)
    }

    const verdict = url.pathname.startsWith('/github/') ? allow(req.method, url.pathname.slice('/github'.length) + url.search, body) : null
    if (!verdict) return no('refused', 'The connector doesn’t pass this on.')

    /** the checks, then the request itself */
    const attempt = async (key: string): Promise<Response | false | 401> => {
      for (const c of verdict.checks) {
        const ok = await check(c, key)
        if (ok !== true) return ok
      }
      return github(key, req.method, verdict.path, verdict.body, req.headers)
    }
    const signedOut = () => no('gh-signed-out', `GitHub doesn’t accept the GitHub CLI’s sign-in for @${who.login} any more.`)

    let key: string
    try {
      key = await o.gh.token(who.login)
    } catch {
      return no('gh-signed-out', `The GitHub CLI is signed out of @${who.login}.`)
    }
    try {
      let res = await attempt(key)
      if (res === 401 || (res instanceof Response && res.status === 401)) {
        // gh may have a newer key than the one remembered
        const fresh = await o.gh.token(who.login, true).catch(() => undefined)
        if (!fresh || fresh === key) return signedOut()
        res = await attempt(fresh)
        if (res === 401 || (res instanceof Response && res.status === 401)) return signedOut()
      }
      if (res === false) return no('refused', 'The connector only does this in Sprawniej workspaces.')
      const headers = new Headers(cors)
      for (const h of SHOWN) if (res.headers.has(h)) headers.set(h, res.headers.get(h)!)
      const empty = res.status === 204 || res.status === 304
      const payload = empty ? null : withoutCloneKey(new Uint8Array(await res.arrayBuffer()))
      if (!empty && !payload) return no('unreachable', 'GitHub’s answer couldn’t be checked.')
      return signed(res.status, headers, payload)
    } catch {
      return no('unreachable', 'GitHub can’t be reached right now.')
    }
  }
}
