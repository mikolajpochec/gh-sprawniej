/** The connector's answers to the Sprawniej page: who may ask, and passing requests on to GitHub with gh's key. */
import type { Pairings } from './pairings.ts'
import { ANSWER_HEADERS, CONNECTOR_HEADER, helloMac, OLDEST_PAGE, PROTOCOL, PROTOCOL_HEADER, readProtocol, keyId, newNonce, openRequest, PROOF_HEADER, readTag, sameMac, SEALED_PATH, sealAnswer, SENT_HEADERS, sessionKey, sizeTag, WINDOW } from './protocol.ts'
import { allow, isWorkspaceName, OURS, reserved, type Check, type Pass } from './rules.ts'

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

/** GitHub's answer: the headers the page reads (src/github/api.ts) */
const SHOWN = ANSWER_HEADERS.filter((h) => h !== CONNECTOR_HEADER.toLowerCase())
/** connecting sends a code, nothing more */
const SMALL = 4096

const TIMEOUT = 60_000
/** a workspace stays known for this long, so a save doesn't ask GitHub again */
const KNOWN = 10 * 60_000
/** the most pages of repositories read for one list (100 each) */
const PAGES = 10
/** repositories asked about in one GraphQL question */
const BATCH = 50

type Refusal = 'not-paired' | 'hello' | 'page-too-old' | 'gh-signed-out' | 'refused' | 'not-workspace' | 'not-clean' | 'unreachable'
const STATUS: Record<Refusal, number> = { 'not-paired': 401, hello: 409, 'page-too-old': 426, 'gh-signed-out': 401, refused: 403, 'not-workspace': 403, 'not-clean': 403, unreachable: 502 }

const text = new TextEncoder()

/**
 * GitHub's short-lived clone key would let the page copy a repository from anywhere: taken out wherever it is as a
 * key, whatever the answer says it is. Text that only mentions it stays. An answer that may name it and can't be
 * read is not passed on (null).
 */
export function withoutCloneKey(body: Uint8Array): Uint8Array | null {
  const raw = new TextDecoder().decode(body)
  // JSON can also write the name with escapes
  if (!raw.includes('temp_clone_token') && !raw.includes('\\u')) return body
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
    return text.encode(JSON.stringify(data))
  } catch {
    // can't be read, or too deep to look through: passed on only when it can't hold the name at all
    return raw.includes('temp_clone_token') || raw.includes('\\u') ? null : body
  }
}

export type Connector = ((req: Request) => Promise<Response>) & {
  /** it has the port now: a link made before may have been caught by something that held the port meanwhile */
  started: () => void
}

export function connector(o: Options): Connector {
  const upstream = o.upstream ?? 'https://api.github.com'
  const hosts = [`127.0.0.1:${o.port}`, `localhost:${o.port}`]
  /** this start of the connector: requests sealed for another one can't be opened */
  const boot = newNonce()
  const sessions = new Map<string, Promise<string>>()
  const session = (id: string, secret: string) => {
    let k = sessions.get(id)
    if (!k) sessions.set(id, (k = sessionKey(secret, boot)))
    return k
  }
  /** requests seen, until both clocks say they are too old to come again */
  const used = new Map<string, { until: number; at: number }>()
  let swept = 0
  /** the newest time a forgotten request was sealed at: one sealed then or before can't come again, whatever the clock says */
  let floor = 0
  const workspaces = new Map<string, number>()

  /** GitHub, with `key`. A workspace that moved answers with its new address: followed by hand, so the key never leaves GitHub */
  async function github(key: string, method: string, path: string, body?: string, from: Record<string, string> = {}): Promise<Response> {
    // a workspace that moved: the same thing at its new address, `/repositories/<id>`, and nothing else
    const inRepo = /^\/repos\/[^/]+\/[^/]+(.*)$/.exec(path)?.[1]
    // the headers Sprawniej always sends (src/github/api.ts), whatever the page asks for
    const headers = new Headers({ Authorization: `Bearer ${key}`, 'User-Agent': 'sprawniej-connector', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' })
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    for (const h of SENT_HEADERS) if (from[h]) headers.set(h, from[h])
    let to = upstream + path
    for (let hops = 0; hops < 4; hops++) {
      // the key goes only over checked TLS, whatever the environment says (NODE_TLS_REJECT_UNAUTHORIZED)
      const res = await fetch(to, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT), tls: { rejectUnauthorized: true } } as RequestInit)
      const next = [301, 302, 307, 308].includes(res.status) ? res.headers.get('location') : null
      if (!next) return res
      const target = new URL(next, to)
      const moved = /^\/repositories\/\d+(.*)$/.exec(target.pathname + target.search)?.[1]
      if (target.origin !== new URL(upstream).origin || inRepo === undefined || moved !== inRepo) break
      to = target.href
    }
    throw new Error('GitHub sent us somewhere else.')
  }

  /**
   * true = fine, false = not a workspace, 'not-clean' = would change files that aren't Sprawniej's, 'behind' = made
   * before the branch moved on (GitHub would refuse it too), 401 = GitHub doesn't take the key
   */
  /** GitHub, for the connector's own questions: GitHub not taking the key is thrown as 401 */
  const asking = (key: string) => async (method: string, path: string, body?: string) => {
    const res = await github(key, method, path, body)
    if (res.status === 401) throw 401
    return res
  }

  /** which of these repositories (owner/name) are workspaces, or empty (a workspace not saved yet), in a few GraphQL questions */
  async function workspacesAmong(repos: string[], key: string): Promise<Set<string>> {
    const ask = asking(key)
    const found = new Set(repos.filter((r) => (workspaces.get(r.toLowerCase()) ?? 0) > Date.now()))
    const unknown = repos.filter((r) => !found.has(r))
    for (let at = 0; at < unknown.length; at += BATCH) {
      const some = unknown.slice(at, at + BATCH)
      const variables: Record<string, string> = {}
      some.forEach((r, i) => ([variables[`o${i}`], variables[`n${i}`]] = r.split('/')))
      const query = `query(${some.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(', ')}) { ${some
        .map((_, i) => `r${i}: repository(owner: $o${i}, name: $n${i}) { isEmpty object(expression: "HEAD:sprawniej.json") { __typename } }`)
        .join(' ')} }`
      const res = await ask('POST', '/graphql', JSON.stringify({ query, variables }))
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
      // a repository GitHub can't find comes back as null next to an error, the rest as usual
      const data = ((await res.json()) as { data?: Record<string, { isEmpty?: boolean; object?: { __typename?: string } | null } | null> }).data
      if (!data) throw new Error('GitHub didn’t say')
      some.forEach((r, i) => {
        const said = data[`r${i}`]
        if (said?.object?.__typename === 'Blob') {
          found.add(r)
          workspaces.set(r.toLowerCase(), Date.now() + KNOWN)
        } else if (said?.isEmpty === true) found.add(r)
      })
    }
    return found
  }

  /** GitHub's list, cut down to what the page may see (`Pass.keep`); anything unexpected is thrown */
  async function kept(keep: NonNullable<Pass['keep']>, res: Response, path: string, key: string): Promise<Response> {
    if (!res.ok) return res
    const list = (await res.json()) as unknown
    if (!Array.isArray(list)) throw new Error('not a list')
    type Item = { name?: unknown; owner?: { login?: unknown }; repository?: { name?: unknown } }
    const answer = (items: unknown[]) => {
      // the version GitHub gave is of the whole list, so it can't be asked about again
      const headers = new Headers(res.headers)
      headers.delete('etag')
      headers.delete('content-length')
      return new Response(JSON.stringify(items), { status: res.status, headers })
    }
    if (keep === 'invitations') return answer(list.filter((i: Item) => isWorkspaceName(i?.repository?.name)))
    // the page stops at a list shorter than a page: everything comes with the first page, the next ones are empty
    if (!/[?&]page=1(?:&|$)/.test(path)) return answer([])
    const all: Item[] = [...list]
    for (let page = 2, last = list.length; last === 100 && page <= PAGES; page++) {
      const more = await asking(key)('GET', path.replace(/([?&])page=1(?=&|$)/, `$1page=${page}`))
      if (!more.ok) throw new Error(`GitHub answered ${more.status}`)
      const next = (await more.json()) as unknown
      if (!Array.isArray(next)) throw new Error('not a list')
      all.push(...next)
      last = next.length
    }
    const named = all.filter((r) => isWorkspaceName(r?.name) && typeof r?.owner?.login === 'string')
    const fullName = (r: Item) => `${r.owner!.login as string}/${r.name as string}`
    const ok = await workspacesAmong(named.map(fullName), key)
    return answer(named.filter((r) => ok.has(fullName(r))))
  }

  async function check(c: Check, key: string): Promise<boolean | 'not-clean' | 'behind' | 401> {
    const get = (path: string) => asking(key)('GET', path)
    // a repository not named as a workspace is never asked about: told apart as "not a workspace", so the page can say why
    if ('repo' in c && !isWorkspaceName(c.repo.split('/')[1])) return false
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
        case 'invitation': {
          // the connector reads the invitations itself: the page's word for where one leads isn't taken
          const res = await get('/user/repository_invitations?per_page=100')
          const waiting = res.ok ? ((await res.json()) as unknown) : null
          const it = Array.isArray(waiting) ? (waiting as { id?: unknown; repository?: { name?: unknown } }[]).find((i) => i?.id === c.id) : undefined
          return isWorkspaceName(it?.repository?.name)
        }
        case 'clean': {
          let parent: string | undefined
          /** a version's top folder, listed in full, or null */
          const top = async (commitSha: string) => {
            const commit = await get(`/repos/${c.repo}/git/commits/${commitSha}`)
            if (!commit.ok) return null
            const read = (await commit.json()) as { tree?: { sha?: string }; parents?: { sha?: string }[] }
            if (commitSha === c.sha) parent = read.parents?.[0]?.sha
            const tree = read.tree?.sha
            if (!tree || !/^[0-9a-f]{40}$/.test(tree)) return null
            const listed = await get(`/repos/${c.repo}/git/trees/${tree}`)
            if (!listed.ok) return null
            const t = (await listed.json()) as { tree?: { path?: string; mode?: string; type?: string; sha?: string }[]; truncated?: boolean }
            // a listing cut short could hide one
            return Array.isArray(t.tree) && t.truncated === false ? t.tree.map((e) => `${e.mode} ${e.type} ${e.sha} ${e.path}`) : null
          }
          const next = await top(c.sha)
          if (!next) return 'not-clean'
          // anything that isn't Sprawniej's: GitHub's own files, and whatever else the workspace holds
          const others = next.filter((e) => {
            const name = e.split(' ').slice(3).join(' ')
            return reserved(name) || !OURS.has(name)
          })
          if (!others.length) return true
          // they may stay, exactly as they are where the branch is now
          const head = await get(`/repos/${c.repo}/git/ref/heads/${c.branch}`)
          const at = head.ok ? ((await head.json()) as { object?: { sha?: string } }).object?.sha : undefined
          const now = at && /^[0-9a-f]{40}$/.test(at) ? await top(at) : null
          if (now !== null && others.every((e) => now.includes(e))) return true
          // made before someone changed them: the page pulls and saves again, as when GitHub says so
          return at && parent && parent !== at ? 'behind' : 'not-clean'
        }
      }
    } catch (e) {
      if (e === 401) return 401
      throw e
    }
  }

  const handle = async (req: Request): Promise<Response> => {
    const origin = req.headers.get('origin') ?? ''
    // only Sprawniej's own page, and only by this computer's own address (a web address can be pointed at 127.0.0.1)
    if (!o.origins.includes(origin) || !hosts.includes(req.headers.get('host') ?? '')) return new Response('Only the Sprawniej page can use this.\n', { status: 403 })

    const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Expose-Headers': [CONNECTOR_HEADER, PROOF_HEADER].join(', ') }
    /** a refusal nobody seals: the page only ever reads it as "connect again" or "hello again" */
    const plain = (why: Refusal, message: string) => Response.json({ message }, { status: STATUS[why], headers: { ...cors, [CONNECTOR_HEADER]: why } })

    if (req.method === 'OPTIONS')
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': [CONNECTOR_HEADER, PROTOCOL_HEADER, 'Content-Type'].join(', '), 'Access-Control-Max-Age': '7200' },
      })

    const url = new URL(req.url)
    if (req.method === 'POST' && url.pathname === '/pair') {
      // anyone on this computer can ask: a big body is never read
      const size = Number(req.headers.get('content-length'))
      if (!req.headers.has('content-length') || !Number.isSafeInteger(size) || size > SMALL) return new Response('Too big.\n', { status: 413, headers: { ...cors, Connection: 'close' } })
      const sent: unknown = await req.json().catch(() => null)
      const code = sent && typeof sent === 'object' ? (sent as { code?: unknown }).code : undefined
      const login = typeof code === 'string' ? o.pairings.useCode(code) : null
      if (!login) return plain('not-paired', 'This link was used already, or it is too old.')
      // in at once, before anything else can happen (`gh sprawniej forget` meanwhile takes it out again)
      const secret = o.pairings.add(login, origin)
      try {
        await o.gh.token(login, true)
      } catch {
        o.pairings.remove(await keyId(secret))
        return plain('gh-signed-out', `The GitHub CLI is signed out of @${login}.`)
      }
      o.onPair?.(login)
      return Response.json({ login, secret }, { headers: cors })
    }

    if (req.method === 'POST' && url.pathname === '/hello') {
      // which start of the connector this is, signed with the browser's secret: the page sends nothing else before
      const h = readTag(req.headers.get(CONNECTOR_HEADER) ?? '')
      const known = h ? o.pairings.find(h.id, origin) : undefined
      if (!h || !known) return plain('not-paired', 'This browser isn’t connected.')
      // a newer page knows how to talk to an older connector, so only a page that is too old is told
      if (readProtocol(req.headers.get(PROTOCOL_HEADER)) < OLDEST_PAGE) return plain('page-too-old', 'This page of Sprawniej is older than the connector. Reload it.')
      return Response.json({ boot, protocol: PROTOCOL }, { headers: { ...cors, [PROOF_HEADER]: await helloMac(known.key, h.nonce, boot, PROTOCOL) } })
    }

    // everything else is sealed for this start of the connector, for this request only
    const tag = url.pathname === SEALED_PATH && req.method === 'POST' ? readTag(req.headers.get(CONNECTOR_HEADER) ?? '') : null
    const who = tag ? o.pairings.find(tag.id, origin) : undefined
    if (!tag || !who) return plain('not-paired', 'This browser isn’t connected.')
    const sealing = await session(who.id, who.key)
    const once = `${who.id}.${tag.nonce}`
    // the body is read only when its tag shows the page sealed it, for this start, at this size, and only once
    const size = Number(req.headers.get('content-length'))
    const fits = !!tag.mac && Number.isSafeInteger(size) && sameMac(tag.mac, await sizeTag(sealing, who.id, tag.nonce, size))
    // sealed for an earlier start, too old, used already or changed: the page seals it again after a new hello
    const again = () => plain('hello', 'Say hello again.')
    if (!fits || used.has(once)) return again()
    const asked = await openRequest(sealing, who.id, tag.nonce, new Uint8Array(await req.arrayBuffer()))
    // checked and noted in one step, with no waiting in between, so two copies can't both get in
    const tick = performance.now()
    if (tick - swept > WINDOW) {
      swept = tick
      for (const [k, u] of used)
        if (u.until < tick && u.at + WINDOW < Date.now()) {
          floor = Math.max(floor, u.at)
          used.delete(k)
        }
    }
    if (!asked || Math.abs(Date.now() - asked.at) > WINDOW || asked.at <= floor || used.has(once)) return again()
    used.set(once, { until: tick + 3 * WINDOW, at: asked.at })
    o.pairings.touch(who.id)

    /** every answer from here is sealed, so only the page can read it, and knows it came from here */
    const sealed = async (status: number, headers: Headers, payload: Uint8Array | null) =>
      new Response(await sealAnswer(sealing, who.id, tag.nonce, status, headers, payload ?? new Uint8Array()), { headers: { ...cors, 'Content-Type': 'application/octet-stream' } })
    const no = (why: Refusal, message: string) => sealed(STATUS[why], new Headers({ 'content-type': 'application/json', [CONNECTOR_HEADER]: why }), text.encode(JSON.stringify({ message })))

    if (asked.method === 'POST' && asked.path === '/unpair') {
      o.pairings.remove(who.id)
      return sealed(204, new Headers(), null)
    }

    const verdict = asked.path.startsWith('/github/') ? allow(asked.method, asked.path.slice('/github'.length), asked.body) : null
    if (!verdict) return no('refused', 'The connector doesn’t pass this on.')

    /** the checks, then the request itself */
    const attempt = async (key: string): Promise<Response | false | 'not-clean' | 'behind' | 401> => {
      for (const c of verdict.checks) {
        const ok = await check(c, key)
        if (ok !== true) return ok
      }
      const res = await github(key, asked.method, verdict.path, verdict.body, asked.headers)
      if (!verdict.keep || res.status === 401) return res
      try {
        return await kept(verdict.keep, res, verdict.path, key)
      } catch (e) {
        if (e === 401) return 401
        throw e
      }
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
      if (res === false) return no('not-workspace', 'The connector only does this in Sprawniej workspaces.')
      if (res === 'not-clean') return no('not-clean', 'The connector changes only Sprawniej’s own files.')
      // GitHub's own answer to a save that is behind, so the page treats it the same
      if (res === 'behind') return sealed(422, new Headers({ 'content-type': 'application/json' }), text.encode(JSON.stringify({ message: 'Update is not a fast forward' })))
      const headers = new Headers()
      for (const h of SHOWN) if (res.headers.has(h)) headers.set(h, res.headers.get(h)!)
      const empty = res.status === 204 || res.status === 304
      const payload = empty ? null : withoutCloneKey(new Uint8Array(await res.arrayBuffer()))
      if (!empty && !payload) return no('unreachable', 'GitHub’s answer couldn’t be checked.')
      return sealed(res.status, headers, payload)
    } catch {
      return no('unreachable', 'GitHub can’t be reached right now.')
    }
  }
  return Object.assign(handle, { started: () => o.pairings.dropCode() })
}
