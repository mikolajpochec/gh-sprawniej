/**
 * GitHub and the connector on real ports, gh made up. Call `fakeWorldEachTest()` at the top of a test file: every test then
 * starts with a fresh one. Sprawniej's own tests of the page talking to the connector use it too.
 */
import { afterEach, beforeEach, expect } from 'bun:test'
import { Pairings, type State } from '../pairings.ts'
import { CONNECTOR_HEADER, helloMac, PROTOCOL, PROTOCOL_HEADER, keyId, openAnswer, PROOF_HEADER, SEALED_PATH, sealRequest, sessionKey } from '../protocol.ts'
import { connector, type Gh } from '../server.ts'

export const APP = 'https://mikolajpochec.github.io'
export const SHA = 'a'.repeat(40)

/** what a test may change: GitHub's answer, gh's keys, the connector itself */
export const fake = {
  answer: (() => new Response()) as (req: Request) => Response,
  tokens: {} as Record<string, string>,
  handler: (() => new Response()) as unknown as ReturnType<typeof connector>,
}

export let github: ReturnType<typeof Bun.serve>
export let local: ReturnType<typeof Bun.serve>
export let pairings: Pairings
export let mem: ReturnType<typeof memory>
export let seen: { method: string; path: string; auth: string | null; body: string; headers: Headers }[]
export let paired: string[]
export const world = {
  notWorkspace: new Set<string>(),
  empty: new Set<string>(),
  dirty: new Map<string, string>(),
  truncated: new Set<string>(),
  /** where a workspace's branch is now (repo → commit) */
  heads: new Map<string, string>(),
  /** a commit's top folder, as GitHub lists it (default: one entry, named by `dirty`) */
  tops: new Map<string, { path: string; type: string; mode: string; sha: string }[]>(),
  /** a commit's parent (default: none) */
  parents: new Map<string, string>(),
  /** repositories GitHub doesn't know, or this account can't see */
  missing: new Set<string>(),
  /** GitHub can't answer which repositories are workspaces */
  checksDown: false,
}

/** GitHub's GraphQL answer to which repositories are workspaces (`isEmpty`, and `sprawniej.json` at the top) */
function workspaceQuestion(body: string): Response | undefined {
  let asked: { query?: string; variables?: Record<string, string> }
  try {
    asked = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!asked.query?.includes('HEAD:sprawniej.json') || !asked.variables) return undefined
  if (world.checksDown) return Response.json({ message: 'Server Error' }, { status: 502 })
  const data: Record<string, unknown> = {}
  const errors: unknown[] = []
  for (const k of Object.keys(asked.variables).filter((v) => v.startsWith('o'))) {
    const i = k.slice(1)
    const repo = `${asked.variables[k]}/${asked.variables[`n${i}`]}`
    if (world.missing.has(repo)) {
      data[`r${i}`] = null
      errors.push({ type: 'NOT_FOUND', path: [`r${i}`] })
    } else data[`r${i}`] = { isEmpty: world.empty.has(repo), object: world.empty.has(repo) || world.notWorkspace.has(repo) ? null : { __typename: 'Blob' } }
  }
  return Response.json(errors.length ? { data, errors } : { data })
}

/** what GitHub says when the connector checks a request first */
export function checks(req: Request, body = ''): Response | undefined {
  const p = new URL(req.url).pathname
  if (req.method === 'POST' && p === '/graphql') return workspaceQuestion(body)
  const no = (status = 404) => Response.json({ message: status === 409 ? 'Git Repository is empty.' : 'Not Found' }, { status })
  let m: RegExpExecArray | null
  if (req.method !== 'GET') return undefined
  if ((m = /^\/repos\/([^/]+\/[^/]+)\/contents\/sprawniej\.json$/.exec(p))) return world.notWorkspace.has(m[1]) || world.empty.has(m[1]) ? no() : Response.json({ type: 'file' })
  if ((m = /^\/repos\/([^/]+\/[^/]+)\/commits$/.exec(p))) return world.empty.has(m[1]) ? no(409) : Response.json([{ sha: SHA }])
  // a commit's tree has the commit's own sha here, so a "dirty" commit has a dirty tree
  if ((m = /\/git\/commits\/([0-9a-f]{40})$/.exec(p))) return Response.json({ sha: m[1], tree: { sha: m[1] }, parents: world.parents.has(m[1]) ? [{ sha: world.parents.get(m[1]) }] : [] })
  if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/ref\/heads\/.+$/.exec(p)) && world.heads.has(m[1])) return Response.json({ object: { sha: world.heads.get(m[1]) } })
  if ((m = /\/git\/trees\/([0-9a-f]{40})$/.exec(p)))
    return Response.json({ tree: world.tops.get(m[1]) ?? [{ path: world.dirty.get(m[1]) ?? 'sprawniej.json', type: 'tree', mode: '040000', sha: m[1] }], truncated: world.truncated.has(m[1]) })
  return undefined
}

export function fakeWorldEachTest() {
beforeEach(() => {
  seen = []
  paired = []
  fake.tokens = { ana: 'gho_ana', ben: 'gho_ben' }
  world.notWorkspace.clear()
  world.empty.clear()
  world.dirty.clear()
  world.truncated.clear()
  world.heads.clear()
  world.tops.clear()
  world.parents.clear()
  world.missing.clear()
  world.checksDown = false
  fake.answer = () => Response.json({ login: 'ana', id: 1, name: 'Ana', avatar_url: 'x' }, { headers: { ETag: 'W/"1"', 'X-OAuth-Scopes': 'repo, read:org', 'Set-Cookie': 'a=b' } })
  github = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url)
      const body = await req.clone().text()
      seen.push({ method: req.method, path: u.pathname + u.search, auth: req.headers.get('authorization'), body, headers: req.headers })
      return checks(req, body) ?? fake.answer(req)
    },
  })
  pairings = new Pairings((mem = memory()))
  const gh: Gh = {
    login: async () => 'ana',
    token: async (login) => {
      if (!fake.tokens[login]) throw new Error('signed out')
      return fake.tokens[login]
    },
  }
  local = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => fake.handler(req) })
  restart = () => {
    fake.handler = connector({ port: local.port!, origins: [APP], pairings, gh, upstream: `http://127.0.0.1:${github.port}`, onPair: (login) => paired.push(login) })
    // it has the port now (main.ts says so once listening works)
    fake.handler.started()
  }
  restart()
})
afterEach(() => {
  void github.stop(true)
  void local.stop(true)
})
}
/** the connector stops and starts again, as after Ctrl+C and `gh sprawniej` */
export let restart: () => void

export interface Call {
  method?: string
  body?: string
  /** headers for GitHub, sealed with the request */
  headers?: Record<string, string>
  /** the outside of the request: Origin, Host */
  outer?: Record<string, string>
  /** seal it with this pairing secret (none: sent as it is, as a stranger or an old page would) */
  secret?: string
  at?: number
  nonce?: string
  /** seal it for this start of the connector (default: ask it with a hello) */
  boot?: string
  /** change one byte of it on the way */
  tamper?: boolean
}
/** the connector's hello: which start it is, signed with the pairing's secret */
export async function hello(secret: string, nonce = 'hello-nonce') {
  const res = await fetch(`http://127.0.0.1:${local.port}/hello`, { method: 'POST', headers: { Origin: APP, [CONNECTOR_HEADER]: `${await keyId(secret)}.${nonce}`, [PROTOCOL_HEADER]: String(PROTOCOL) } })
  return { res, nonce }
}
export async function bootOf(secret: string) {
  const { res, nonce } = await hello(secret)
  const { boot, protocol } = (await res.json()) as { boot: string; protocol: number }
  expect(res.headers.get(PROOF_HEADER)).toBe(await helloMac(secret, nonce, boot, protocol))
  return boot
}
export const sealedTo = (body: Uint8Array, header: string, outer: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${local.port}${SEALED_PATH}`, { method: 'POST', headers: { Origin: APP, 'Content-Type': 'application/octet-stream', [CONNECTOR_HEADER]: header, ...outer }, body })
/** `res`: the connector's answer, opened when it was sealed (`sealed`); `outer`: what went over the wire */
export async function call(path: string, c: Call = {}) {
  const method = c.method ?? 'GET'
  if (!c.secret) {
    const res = await fetch(`http://127.0.0.1:${local.port}${path}`, { method, headers: { Origin: APP, ...c.outer, ...c.headers }, body: c.body })
    return { res, sealed: false, outer: res }
  }
  const boot = c.boot ?? (await bootOf(c.secret).catch(() => 'unknown'))
  const s = await sealRequest(c.secret, boot, { method, path, body: c.body, headers: c.headers }, c.at, c.nonce)
  const body = s.body.slice()
  if (c.tamper) body[body.length - 1] ^= 1
  const outer = await sealedTo(body, s.header, c.outer)
  const opened = outer.ok ? await openAnswer(await sessionKey(c.secret, boot), await keyId(c.secret), s.nonce, new Uint8Array(await outer.clone().arrayBuffer())) : null
  const res = opened ? new Response([204, 205, 304].includes(opened.status) ? null : opened.body, { status: opened.status, headers: opened.headers }) : outer
  return { res, sealed: !!opened, outer, sent: s, boot }
}
export const ana = () => pairings.add('ana', APP)
export const refusedAs = (res: Response) => res.headers.get(CONNECTOR_HEADER)
export const writes = () => seen.filter((s) => s.method !== 'GET')

export function memory(): { load: () => State; save: (s: State) => void; saves: number; state: State } {
  const m = {
    state: { browsers: [] } as State,
    saves: 0,
    load: () => structuredClone(m.state),
    save: (s: State) => {
      m.saves++
      m.state = structuredClone(s)
    },
  }
  return m
}
