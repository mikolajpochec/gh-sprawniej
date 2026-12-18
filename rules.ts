/**
 * What the connector passes on to GitHub: the requests Sprawniej makes (src/github/api.ts), with the bodies it sends,
 * and only for workspaces. A new call in api.ts needs a line here too, or the connector refuses it.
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
  | { kind: 'clean'; repo: string; sha: string; branch: string }
  /** an invitation waiting for this account, to a repository named as a workspace */
  | { kind: 'invitation'; id: number }

export interface Pass {
  /** GitHub's path */
  path: string
  /** the body as GitHub gets it: rebuilt from what was checked */
  body?: string
  checks: Check[]
  /** GitHub's answer is cut down before the page gets it: only workspaces, or only invitations to them (server.ts) */
  keep?: 'workspaces' | 'invitations'
}

/**
 * Sprawniej names every workspace it makes `workspace-sprawniej-…` (src/features/onboarding/repoNames.ts), and the
 * connector touches no other repository: their names don't even reach the page. GitHub's names don't mind capitals.
 */
export const isWorkspaceName = (name: unknown): boolean => typeof name === 'string' && /^workspace-sprawniej-./i.test(name)

type Body = Record<string, unknown>
type V = (v: unknown) => boolean

const str: V = (v) => typeof v === 'string'
const bool: V = (v) => typeof v === 'boolean'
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
  (each: V, max: number): V =>
  (v) =>
    Array.isArray(v) && v.length <= max && v.every(each)

/** characters some file systems leave out of a name, so `.g<this>it` would be read as `.git` there */
// each listed on its own on purpose: none of them is meant to combine with what comes before
// oxlint-disable-next-line no-misleading-character-class
const IGNORED = /[\u00ad\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/

/**
 * A name git, GitHub or a computer could take for one of their own: `.git`, `.github`, git's setting files
 * (`.gitmodules`, ...), Windows' short names (`GIT~1`), and names that end in a dot or a space (Windows drops those).
 */
export function reserved(name: string): boolean {
  const n = name.toLowerCase()
  return (
    n.startsWith('.git') ||
    // GitHub runs what is in it when someone opens a codespace
    n.startsWith('.devcontainer') ||
    // Windows' short names, also with a stream after them (`GIT~1::$INDEX_ALLOCATION`) or an extension
    /~\d+(?:$|[.:])/.test(n) ||
    /[. ]$/.test(n) ||
    // characters Windows doesn't allow in a name, or reads as a stream
    // oxlint-disable-next-line no-control-regex -- control characters are what it looks for
    /[<>:"|?*\u0000-\u001f]/.test(n) ||
    IGNORED.test(n)
  )
}

/**
 * What Sprawniej keeps at the top of a workspace (src/data/files.ts, `classify`, and pictures in `assets/`). Nothing
 * else there is changed through the connector: GitHub, a codespace or a workflow already in the workspace may run it
 * (`package.json`, `.vscode/`, `Makefile`...). A new folder for the app needs a connector release first.
 */
export const OURS = new Set(['sprawniej.json', 'people', 'labels', 'statuses', 'builtin-statuses', 'teams', 'projects', 'views', 'inbox', 'state', 'assets'])

/** a file's place in a workspace: plain names only, never GitHub's or git's own */
const filePath: V = (v) => {
  if (typeof v !== 'string' || !v || v.startsWith('/') || /[\\\0]/.test(v)) return false
  // anywhere: a folder from deeper down can become the top of a later save (as base_tree)
  return v.split('/').every((p) => p !== '' && p !== '.' && p !== '..' && !reserved(p))
}
/** a file (never a folder or a link), given as text or as a blob already uploaded, or removed (sha null) */
/** a file Sprawniej saves: `sprawniej.json`, or one inside its own folders */
const savedPath: V = (v) => {
  if (!filePath(v)) return false
  const [top, ...rest] = (v as string).split('/')
  return top === 'sprawniej.json' ? rest.length === 0 : OURS.has(top) && rest.length > 0
}
const treeEntry: V = (v) => {
  const e = exact(v, { path: savedPath, mode: is('100644'), type: is('blob') }, { content: str, sha: (x) => x === null || sha(x) })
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
  const vars = BLOBS.test(q) ? exact(o.variables, { owner: name, name }) : q === HISTORY ? exact(o.variables, { owner: name, name, path: filePath, first: is(100) }) : null
  return vars ? o : null
}

const N = '([^/]+)'
const REPO = `/repos/${N}/${N}`
const ORG = `/orgs/${N}`

interface Route {
  method: string
  path: string
  /** what may follow `?`: exactly these keys, each once, each value as given */
  query?: Record<string, RegExp>
  /** the body it must have; no `body` = none at all */
  body?: (b: unknown, m: string[]) => Body | null
  checks?: (m: string[], b: Body | undefined) => Check[]
  keep?: Pass['keep']
}

const repoOf = (m: string[], i = 1) => `${m[i]}/${m[i + 1]}`
const workspace = (m: string[]): Check[] => [{ kind: 'workspace', repo: repoOf(m) }]
const readable = (m: string[]): Check[] => [{ kind: 'readable', repo: repoOf(m) }]
/**
 * Only the names Sprawniej gives (src/features/onboarding/repoNames.ts), so never one GitHub gives a meaning of its
 * own (the organization's profile `.github`, a website `x.github.io`, the account's page), however GitHub reads it.
 */
const repoName: V = (v) => typeof v === 'string' && /^workspace-sprawniej-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v) && v.length <= 100
const NEW_REPO = (b: unknown) =>
  exact(b, { name: repoName, private: is(true) }, { description: str, has_issues: bool, has_wiki: bool, has_projects: bool, auto_init: bool })

const SHA = '[0-9a-f]{40}'
const HUNDRED = { per_page: /^100$/ }
const PAGE = /^[1-9]\d{0,3}$/

const LIST: Route[] = [
  { method: 'GET', path: '/user' },
  { method: 'GET', path: `/users/${N}` },
  { method: 'GET', path: REPO, checks: readable },
  { method: 'GET', path: '/user/repos', query: { ...HUNDRED, page: PAGE, sort: /^updated$/, affiliation: /^owner,collaborator,organization_member$/ }, keep: 'workspaces' },
  { method: 'GET', path: '/user/orgs', query: HUNDRED },
  { method: 'GET', path: '/user/repository_invitations', query: HUNDRED, keep: 'invitations' },
  // who has access: only for a workspace
  // also before a new workspace's first save
  { method: 'GET', path: `${REPO}/assignees`, query: { ...HUNDRED, page: PAGE }, checks: readable },
  { method: 'GET', path: `${REPO}/invitations`, query: HUNDRED, checks: workspace },
  // a branch, also in a repository with nothing in it yet (a workspace being created)
  { method: 'GET', path: `${REPO}/git/ref/heads/.+`, checks: readable },
  { method: 'GET', path: `${REPO}/compare/${SHA}\\.\\.\\.${SHA}`, query: { per_page: /^300$/ }, checks: workspace },
  { method: 'GET', path: `${REPO}/git/trees/${SHA}`, query: { recursive: /^1$/ }, checks: workspace },
  { method: 'GET', path: `${REPO}/git/(?:commits|blobs)/${SHA}`, checks: workspace },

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
  { method: 'POST', path: `${REPO}/git/trees`, body: (b) => exact(b, { tree: list(treeEntry, 50_000) }, { base_tree: sha }), checks: workspace },
  { method: 'POST', path: `${REPO}/git/commits`, body: (b) => exact(b, { message: str, tree: sha, parents: (v) => Array.isArray(v) && v.length === 1 && sha(v[0]), author: person, committer: person }), checks: workspace },

  { method: 'PUT', path: `${REPO}/collaborators/${N}`, body: (b) => exact(b, { permission: is('push') }), checks: workspace },
  // the first file of a new workspace; every later save goes through git/trees
  {
    method: 'PUT',
    path: `${REPO}/contents/sprawniej\\.json`,
    body: (b) => exact(b, { message: str, content: str, author: person, committer: person }),
    checks: (m) => [{ kind: 'empty', repo: repoOf(m) }],
  },

  { method: 'PATCH', path: '/user/repository_invitations/(\\d{1,15})', checks: (m) => [{ kind: 'invitation', id: Number(m[1]) }] },
  {
    method: 'PATCH',
    path: `${REPO}/git/refs/heads/(.+)`,
    body: (b) => exact(b, { sha, force: is(false) }),
    checks: (m, b) => [...workspace(m), { kind: 'clean', repo: repoOf(m), sha: b!.sha as string, branch: m[3] }],
  },
]
const ROUTES = LIST.map((r) => ({ ...r, re: new RegExp(`^${r.path}$`) }))

/** the part after `?` is exactly what the route allows */
function queryFits(query: string | null, allowed: Record<string, RegExp> | undefined): boolean {
  if (query === null) return !allowed
  if (!allowed || !/^[\w=&,.-]+$/.test(query)) return false
  const pairs = query.split('&').map((p) => p.split('='))
  const keys = pairs.map(([k]) => k)
  return (
    pairs.every((p) => p.length === 2 && Object.hasOwn(allowed, p[0]) && allowed[p[0]].test(p[1])) &&
    new Set(keys).size === keys.length &&
    keys.length === Object.keys(allowed).length
  )
}

/** what to do with a request: pass it (after the checks), or refuse it (null) */
export function allow(method: string, path: string, body?: string): Pass | null {
  if (!/^\/[^/\\]/.test(path)) return null
  const q = path.indexOf('?')
  const where = q < 0 ? path : path.slice(0, q)
  const query = q < 0 ? null : path.slice(q + 1)
  if (query !== null && method !== 'GET') return null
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
    if (!queryFits(query, r.query)) return null
    let checked: Body | undefined
    if (r.body) {
      let parsed: unknown
      try {
        parsed = JSON.parse(body ?? '')
      } catch {
        return null
      }
      checked = r.body(parsed, m) ?? undefined
      if (!checked) return null
    } else if (body) return null
    // only repositories named as workspaces, in the address or asked about in GraphQL
    if (r.path.startsWith('/repos/') && !isWorkspaceName(m[2])) return null
    if (r.path === '/graphql' && !isWorkspaceName((checked!.variables as { name: unknown }).name)) return null
    return { path, ...(checked && { body: JSON.stringify(checked) }), checks: r.checks?.(m, checked) ?? [], ...(r.keep && { keep: r.keep }) }
  }
  return null
}
