/**
 * What the connector passes on to GitHub: the requests Sprawniej makes (src/github/api.ts), with the bodies it sends,
 * and only for workspaces. A new call in api.ts needs a line here too (tests/connector.test.ts makes every call).
 */

/** asked of GitHub before the request goes out (server.ts) */
export type Check =
  /** a Sprawniej workspace: it has sprawniej.json at the top */
  | { kind: 'workspace'; repo: string }
  /** a workspace, or a repository with nothing in it yet (reading it shows nothing else) */
  | { kind: 'readable'; repo: string }
  /** a repository with nothing saved yet (a workspace being created) */
  | { kind: 'empty'; repo: string }
  /** a saved version with no `.github` folder at the top, which GitHub would run */
  | { kind: 'clean'; repo: string; sha: string }

export interface Pass {
  /** GitHub's path */
  path: string
  /** the body as GitHub gets it: rebuilt from what was checked */
  body?: string
  checks: Check[]
}

type Body = Record<string, unknown>
type V = (v: unknown) => boolean

const str: V = (v) => typeof v === 'string'
const bool: V = (v) => typeof v === 'boolean'
const int: V = (v) => Number.isSafeInteger(v)
const is =
  (x: unknown): V =>
  (v) =>
    v === x
const sha: V = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v)
/** an account's or repository's name as GitHub allows it (it goes into the address a check is made at) */
const name: V = (v) => typeof v === 'string' && /^[\w.-]{1,100}$/.test(v) && !/^\.+$/.test(v)

/** exactly these keys (`need`, and some of `may`), each of the right kind; anything else and it's refused */
function exact(b: unknown, need: Record<string, V>, may: Record<string, V> = {}): Body | null {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null
  const o = b as Body
  for (const k of Object.keys(o)) if (!Object.hasOwn(need, k) && !Object.hasOwn(may, k)) return null
  for (const [k, ok] of Object.entries(need)) if (!Object.hasOwn(o, k) || !ok(o[k])) return null
  for (const [k, ok] of Object.entries(may)) if (Object.hasOwn(o, k) && !ok(o[k])) return null
  return o
}
const shape =
  (need: Record<string, V>, may?: Record<string, V>): V =>
  (v) =>
    exact(v, need, may) !== null
const person = shape({ name: str, email: str }, { date: str })
const list =
  (each: V, max = 1000): V =>
  (v) =>
    Array.isArray(v) && v.length <= max && v.every(each)

/** a file's place in a workspace: plain names only, never GitHub's own folder */
const filePath: V = (v) => {
  if (typeof v !== 'string' || !v || v.startsWith('/') || /[\\\0]/.test(v)) return false
  const parts = v.split('/')
  // anywhere: a folder from deeper down can become the top of a later save (as base_tree)
  return parts.every((p) => p !== '' && p !== '.' && p !== '..' && !['.github', '.git'].includes(p.toLowerCase()))
}
/** a file (never a folder or a link), given as text or as a blob already uploaded, or removed (sha null) */
const treeEntry: V = (v) => {
  const e = exact(v, { path: filePath, mode: is('100644'), type: is('blob') }, { content: str, sha: (x) => x === null || sha(x) })
  return !!e && Object.hasOwn(e, 'content') !== Object.hasOwn(e, 'sha')
}

/** the two GraphQL questions Sprawniej asks (src/github/api.ts: getBlobs, fileHistory), word for word */
const BLOB = String.raw`b\d{1,3}: object\(oid: "[0-9a-f]{40}"\) \{ \.\.\. on Blob \{ text isBinary isTruncated \} \}`
const BLOBS = new RegExp(String.raw`^query\(\$owner: String!, \$name: String!\) \{ repository\(owner: \$owner, name: \$name\) \{ ${BLOB}(?:\n${BLOB}){0,99} \} \}$`)
const HISTORY = `query($owner: String!, $name: String!, $path: String!, $first: Int!) { repository(owner: $owner, name: $name) {
    object(expression: "HEAD") { ... on Commit { history(first: $first, path: $path) { nodes {
      oid committedDate message author { name user { login } } file(path: $path) { object { ... on Blob { text } } }
    } } } } } }`

function graphql(b: unknown): Body | null {
  const o = exact(b, { query: str, variables: (v) => !!v && typeof v === 'object' })
  if (!o) return null
  const q = o.query as string
  const vars = BLOBS.test(q) ? exact(o.variables, { owner: name, name }) : q === HISTORY ? exact(o.variables, { owner: name, name, path: filePath, first: int }) : null
  return vars ? o : null
}

const N = '([^/]+)'
const REPO = `/repos/${N}/${N}`
const ORG = `/orgs/${N}`

interface Route {
  method: string
  path: string
  /** the body it must have; no `body` = none at all */
  body?: (b: unknown) => Body | null
  checks?: (m: string[], b: Body | undefined) => Check[]
}

const repoOf = (m: string[], i = 1) => `${m[i]}/${m[i + 1]}`
const workspace = (m: string[]): Check[] => [{ kind: 'workspace', repo: repoOf(m) }]
const readable = (m: string[]): Check[] => [{ kind: 'readable', repo: repoOf(m) }]
const NEW_REPO = (b: unknown) =>
  exact(b, { name: str, private: is(true) }, { description: str, has_issues: bool, has_wiki: bool, has_projects: bool, auto_init: bool })

const LIST: Route[] = [
  ...['/user', '/user/(?:repos|orgs|repository_invitations)', `/users/${N}`, REPO].map((path) => ({ method: 'GET', path })),
  ...[`${REPO}/(?:assignees|invitations)`, `${REPO}/compare/[^/]+`, `${REPO}/git/ref/heads/.+`, `${REPO}/git/(?:commits|trees|blobs)/[^/]+`].map((path) => ({
    method: 'GET',
    path,
    checks: readable,
  })),

  {
    method: 'POST',
    path: '/graphql',
    body: graphql,
    checks: (_, b) => {
      const v = b!.variables as { owner: string; name: string }
      return [{ kind: 'workspace', repo: `${v.owner}/${v.name}` }]
    },
  },
  { method: 'POST', path: '/user/repos', body: NEW_REPO },
  { method: 'POST', path: `${ORG}/repos`, body: NEW_REPO },
  { method: 'POST', path: `${REPO}/git/blobs`, body: (b) => exact(b, { content: str, encoding: (v) => v === 'utf-8' || v === 'base64' }), checks: workspace },
  { method: 'POST', path: `${REPO}/git/trees`, body: (b) => exact(b, { tree: list(treeEntry) }, { base_tree: sha }), checks: workspace },
  { method: 'POST', path: `${REPO}/git/commits`, body: (b) => exact(b, { message: str, tree: sha, parents: list(sha, 2), author: person, committer: person }), checks: workspace },

  { method: 'PUT', path: `${REPO}/collaborators/${N}`, body: (b) => exact(b, { permission: is('push') }), checks: workspace },
  // the first file of a new workspace; every later save goes through git/trees
  {
    method: 'PUT',
    path: `${REPO}/contents/sprawniej\\.json`,
    body: (b) => exact(b, { message: str, content: str, author: person, committer: person }),
    checks: (m) => [{ kind: 'empty', repo: repoOf(m) }],
  },

  { method: 'PATCH', path: '/user/repository_invitations/\\d+' },
  {
    method: 'PATCH',
    path: `${REPO}/git/refs/heads/.+`,
    body: (b) => exact(b, { sha, force: is(false) }),
    checks: (m, b) => [...workspace(m), { kind: 'clean', repo: repoOf(m), sha: b!.sha as string }],
  },
]
const ROUTES = LIST.map((r) => ({ ...r, re: new RegExp(`^${r.path}$`) }))

/** GET may ask for pages, sorting and the like; nothing else carries anything in its address */
const QUERY = new Set(['per_page', 'page', 'sort', 'affiliation', 'recursive'])

/** what to do with a request: pass it (after the checks), or refuse it (null) */
export function allow(method: string, path: string, body?: string): Pass | null {
  if (!/^\/[^/\\]/.test(path)) return null
  const q = path.indexOf('?')
  const where = q < 0 ? path : path.slice(0, q)
  if (q >= 0 && (method !== 'GET' || ![...new URLSearchParams(path.slice(q + 1)).keys()].every((k) => QUERY.has(k)))) return null
  // the address as GitHub reads it must be the one checked here: nothing hidden in it
  let plain: string
  try {
    plain = decodeURIComponent(where)
  } catch {
    return null
  }
  if (/[%\\?#\s]/.test(plain) || plain.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..')) return null
  // a "/" inside a name is only right in a branch's name
  if (/%2f/i.test(where.replace(/\/git\/refs?\/heads\/.+$/, ''))) return null

  for (const r of ROUTES) {
    const m = r.method === method ? r.re.exec(where) : null
    if (!m) continue
    let checked: Body | undefined
    if (r.body) {
      let parsed: unknown
      try {
        parsed = JSON.parse(body ?? '')
      } catch {
        return null
      }
      checked = r.body(parsed) ?? undefined
      if (!checked) return null
    } else if (body) return null
    return { path, ...(checked && { body: JSON.stringify(checked) }), checks: r.checks?.(m, checked) ?? [] }
  }
  return null
}
