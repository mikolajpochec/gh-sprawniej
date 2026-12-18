import { beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allow, type Pass } from '../rules.ts'
import { CODE_LASTS, EXPIRES, Pairings } from '../pairings.ts'
import { fileStore } from '../store.ts'
import { CONNECTOR_HEADER, helloMac, OLDEST_PAGE, PROTOCOL, PROTOCOL_HEADER, keyId, openAnswer, openRequest, PROOF_HEADER, readTag, SEALED_PATH, sealAnswer, sealRequest, sessionKey, sizeTag, WINDOW } from '../protocol.ts'
import { connector, type Gh } from '../server.ts'
import { fakeWorldEachTest, APP, SHA, fake, github, local, pairings, mem, seen, paired, world, restart, hello, bootOf, sealedTo, call, ana, refusedAs, writes, memory } from './harness.ts'

fakeWorldEachTest()

const base = '/repos/acme/workspace-sprawniej-web'
const myRepos = (page: number) => `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`
const repoInfo = (full: string) => ({ name: full.split('/')[1], full_name: full, owner: { login: full.split('/')[0] }, private: true, permissions: { push: true } })
const json = (v: unknown) => JSON.stringify(v)
const pass = (method: string, path: string, body?: unknown) => allow(method, path, body === undefined ? undefined : typeof body === 'string' ? body : json(body))
const passed = pass

describe('protocol: the secret is never sent, requests and answers are sealed', () => {
  const dec = new TextDecoder()
  const req = { method: 'PATCH', path: '/github/x', body: '{"a":"SALARY"}', headers: { 'If-None-Match': 'W/"1"' } }

  test('a sealed request names the pairing without its secret, and hides everything it asks', async () => {
    const { header, nonce, body } = await sealRequest('s3cret', 'boot1', req, 1000, 'n1')
    // the pairing, the nonce, and a tag that only the page and the connector can make, for a body of this size
    expect(header).toStartWith(`${await keyId('s3cret')}.n1.`)
    expect(readTag(header)).toEqual({ id: await keyId('s3cret'), nonce: 'n1', mac: header.split('.')[2] })
    expect(await sizeTag(await sessionKey('s3cret', 'boot1'), await keyId('s3cret'), 'n1', body.length)).toBe(header.split('.')[2])
    expect(await sizeTag(await sessionKey('s3cret', 'boot2'), await keyId('s3cret'), 'n1', body.length)).not.toBe(header.split('.')[2])
    expect(await sizeTag(await sessionKey('s3cret', 'boot1'), await keyId('s3cret'), 'n1', body.length + 1)).not.toBe(header.split('.')[2])
    expect(nonce).toBe('n1')
    const raw = dec.decode(body)
    for (const hidden of ['s3cret', 'PATCH', '/github/x', 'SALARY', 'If-None-Match', 'W/"1"']) expect([hidden, raw.includes(hidden)]).toEqual([hidden, false])
    const key = await sessionKey('s3cret', 'boot1')
    expect(await openRequest(key, await keyId('s3cret'), 'n1', body)).toEqual({ at: 1000, method: 'PATCH', path: '/github/x', body: '{"a":"SALARY"}', headers: { 'if-none-match': 'W/"1"' } })
  })

  test('a sealed request opens only with its own key, pairing and nonce, unchanged', async () => {
    const { body } = await sealRequest('s3cret', 'boot1', req, 1000, 'n1')
    const id = await keyId('s3cret')
    const key = await sessionKey('s3cret', 'boot1')
    const changed = body.slice()
    changed[changed.length - 1] ^= 1
    for (const [k, i, n, b] of [
      [await sessionKey('other', 'boot1'), id, 'n1', body],
      [await sessionKey('s3cret', 'boot2'), id, 'n1', body],
      [key, await keyId('other'), 'n1', body],
      [key, id, 'n2', body],
      [key, id, 'n1', changed],
      [key, id, 'n1', new Uint8Array()],
    ] as [string, string, string, Uint8Array][])
      expect(await openRequest(k, i, n, b)).toBeNull()
  })

  test('a request with no body stays one with no body', async () => {
    const { body } = await sealRequest('s', 'b', { method: 'GET', path: '/github/user' }, 5, 'n')
    expect(await openRequest(await sessionKey('s', 'b'), await keyId('s'), 'n', body)).toEqual({ at: 5, method: 'GET', path: '/github/user', headers: {} })
  })

  test('an answer is sealed for its request: status, the headers the page reads, and the body', async () => {
    const key = await sessionKey('s', 'b')
    const id = await keyId('s')
    const payload = new TextEncoder().encode('{"sha":"SECRET-SHA"}')
    const headers = new Headers({ 'content-type': 'application/json', etag: 'W/"1"', 'x-unrelated': '1', 'x-sprawniej-connector': 'refused' })
    const sealed = await sealAnswer(key, id, 'n', 403, headers, payload)
    expect(dec.decode(sealed)).not.toContain('SECRET-SHA')
    const opened = (await openAnswer(key, id, 'n', sealed))!
    expect(opened.status).toBe(403)
    expect(opened.headers.get('etag')).toBe('W/"1"')
    expect(opened.headers.get('x-sprawniej-connector')).toBe('refused')
    expect(opened.headers.get('x-unrelated')).toBeNull()
    expect(dec.decode(opened.body)).toBe('{"sha":"SECRET-SHA"}')
    // a request's seal can't be passed off as an answer, nor an answer for another request
    expect(await openAnswer(key, id, 'm', sealed)).toBeNull()
    expect(await openAnswer(key, id, 'n', (await sealRequest('s', 'b', req, 1, 'n')).body)).toBeNull()
    expect(await openRequest(key, id, 'n', sealed)).toBeNull()
  })

  test('each start of the connector has its own keys, and says which with a signed hello', async () => {
    expect(await sessionKey('s', 'a')).not.toBe(await sessionKey('s', 'b'))
    expect(await sessionKey('s', 'a')).not.toBe(await sessionKey('t', 'a'))
    expect(await sessionKey('s', 'a')).not.toBe('s')
    expect(await helloMac('s', 'n', 'boot', 1)).not.toBe(await helloMac('s', 'm', 'boot', 1))
    expect(await helloMac('s', 'n', 'boot', 1)).not.toBe(await helloMac('t', 'n', 'boot', 1))
    // the version is signed too, so nothing on the way can make a connector look older or newer
    expect(await helloMac('s', 'n', 'boot', 1)).not.toBe(await helloMac('s', 'n', 'boot', 2))
    expect(await helloMac('s', 'n', 'boot', 1)).not.toBe(await helloMac('s', 'n', 'boot1', 1))
  })

  test('each request gets its own nonce, and the same request never looks the same twice', async () => {
    const a = await sealRequest('s', 'b', { method: 'GET', path: '/x' })
    const b = await sealRequest('s', 'b', { method: 'GET', path: '/x' })
    expect(a.nonce).not.toBe(b.nonce)
    expect(a.nonce.length).toBeGreaterThanOrEqual(16)
    expect(a.body).not.toEqual(b.body)
  })

  test('a pairing’s id is a hash, the same each time', async () => {
    expect(await keyId('s')).toBe(await keyId('s'))
    expect(await keyId('s')).not.toBe(await keyId('t'))
    expect(await keyId('s')).toMatch(/^[0-9a-f]{32}$/)
  })

  test('reads only well-formed tags', () => {
    for (const h of ['', 'abc', 'a.b.c', 'x.n', 'a'.repeat(32) + '.', 'a'.repeat(32) + '.n.m', 'a'.repeat(32) + '.n.' + 'g'.repeat(64), 'a'.repeat(32) + '.n.' + 'a'.repeat(64) + '.x'])
      expect([h, readTag(h)]).toEqual([h, null])
    expect(readTag('a'.repeat(32) + '.n-1_2')).toEqual({ id: 'a'.repeat(32), nonce: 'n-1_2' })
    expect(readTag('a'.repeat(32) + '.n.' + 'b'.repeat(64))).toEqual({ id: 'a'.repeat(32), nonce: 'n', mac: 'b'.repeat(64) })
  })
})

describe('allow: only what Sprawniej asks GitHub, only for workspaces', () => {
  test('reading and saving a workspace passes, after checking it is one', () => {
    expect(passed('GET', '/user')).toEqual({ path: '/user', checks: [] })
    const repos = '/user/repos?per_page=100&page=1&sort=updated&affiliation=owner,collaborator,organization_member'
    expect(passed('GET', repos)?.path).toBe(repos)
    expect(passed('GET', `${base}/git/ref/heads/feat%2Fx`)?.path).toBe(`${base}/git/ref/heads/feat%2Fx`)
    const tree = passed('POST', `${base}/git/trees`, { base_tree: SHA, tree: [{ path: 'teams/ENG/team.json', mode: '100644', type: 'blob', content: '{}' }] })
    expect(tree?.checks).toEqual([{ kind: 'workspace', repo: 'acme/workspace-sprawniej-web' }])
    const move = passed('PATCH', `${base}/git/refs/heads/main`, { sha: SHA, force: false })
    expect(move?.checks).toEqual([
      { kind: 'workspace', repo: 'acme/workspace-sprawniej-web' },
      { kind: 'clean', repo: 'acme/workspace-sprawniej-web', sha: SHA, branch: 'main' },
    ])
    expect(passed('PUT', `${base}/contents/sprawniej.json`, { message: 'm', content: 'e30=', author: { name: 'A', email: 'a@x' }, committer: { name: 'A', email: 'a@x' } })?.checks).toEqual([
      { kind: 'empty', repo: 'acme/workspace-sprawniej-web' },
    ])
  })

  test('GitHub gets the body that was checked, nothing more', () => {
    const p = passed('PATCH', `${base}/git/refs/heads/main`, '{"sha":"' + SHA + '","force":true,"force":false}') as Pass
    expect(JSON.parse(p.body!)).toEqual({ sha: SHA, force: false })
    expect(p.body).not.toContain('true')
  })

  test('refuses everything else an account can do', () => {
    const no: [string, string, unknown?][] = [
      ['DELETE', base],
      ['PATCH', base, { private: false }],
      ['GET', '/user/emails'],
      ['POST', '/user/keys', {}],
      ['GET', '/gists'],
      ['PUT', `${base}/contents/.github/workflows/x.yml`, {}],
      ['PUT', `${base}/contents/package.json`, {}],
      ['GET', `${base}/actions/secrets`],
      ['POST', `${base}/hooks`, {}],
      ['POST', `${base}/keys`, {}],
      ['GET', `${base}/keys`],
      ['CONNECT', '/user'],
    ]
    for (const [m, p, b] of no) expect([m, p, pass(m, p, b)]).toEqual([m, p, null])
  })

  test('refuses tricks in the address', () => {
    for (const p of [
      '//evil.example/user',
      'https://evil.example/user',
      '@evil.example/user',
      '\\\\evil.example/user',
      '/users/x/../../gists',
      '/users/..%2Fgists',
      '/users/%252e%252e%252fgists',
      `${base}/git/ref/heads/%2e%2e%2f%2e%2e%2fhooks`,
      `${base}/git/ref/heads/%zz`,
      '/user?evil=1',
    ])
      expect([p, pass('GET', p)]).toEqual([p, null])
  })

  test('asks GitHub only what Sprawniej asks, with the values it uses', () => {
    const OTHER = 'b'.repeat(40)
    for (const p of [
      '/user/repos?per_page=100&page=2&sort=updated&affiliation=owner,collaborator,organization_member',
      '/user/orgs?per_page=100',
      `${base}/assignees?per_page=100&page=1`,
      `${base}/invitations?per_page=100`,
      '/user/repository_invitations?per_page=100',
      `${base}/git/trees/${SHA}?recursive=1`,
      `${base}/compare/${SHA}...${OTHER}?per_page=300`,
      `${base}/git/commits/${SHA}`,
      `${base}/git/blobs/${SHA}`,
    ])
      expect([p, pass('GET', p)?.path]).toEqual([p, p])
    for (const p of [
      '/user/repos?per_page=100&page=1&sort=created&affiliation=owner,collaborator,organization_member',
      '/user/repos?per_page=100&affiliation=owner',
      '/user/orgs?per_page=100&per_page=1',
      '/user/orgs?per_page=1;x=1',
      '/user?per_page=100',
      `${base}/git/trees/${SHA}?recursive=1;ref=x`,
      `${base}/git/trees/${SHA}?recursive=0`,
      `${base}/assignees?per_page=100&recursive=1`,
      `${base}/compare/main...victim:fork:main`,
      `${base}/compare/${SHA}..${OTHER}`,
      `${base}/compare/${SHA}...${OTHER}?per_page=1`,
      `${base}/git/commits/main`,
      `${base}/git/trees/HEAD`,
      `${base}/git/blobs/${SHA}:x`,
    ])
      expect([p, pass('GET', p)]).toEqual([p, null])
  })

  test('invitations are only listed for a workspace; a branch and who can be assigned can be read in an empty repository too (a new workspace asks before its first save)', () => {
    expect(passed('GET', `${base}/invitations?per_page=100`)?.checks).toEqual([{ kind: 'workspace', repo: 'acme/workspace-sprawniej-web' }])
    for (const p of [`${base}/assignees?per_page=100&page=1`, `${base}/git/ref/heads/main`]) expect([p, passed('GET', p)?.checks]).toEqual([p, [{ kind: 'readable', repo: 'acme/workspace-sprawniej-web' }]])
  })

  test('a save has exactly one parent', () => {
    const commit = (parents: string[]) => pass('POST', `${base}/git/commits`, { message: 'm', tree: SHA, parents, author: { name: 'A', email: 'a@x' }, committer: { name: 'A', email: 'a@x' } })
    expect(commit([SHA])).not.toBeNull()
    expect(commit([])).toBeNull()
    expect(commit([SHA, SHA])).toBeNull()
  })

  test('a change never carries anything in its address', () => {
    expect(pass('PATCH', `${base}/git/refs/heads/main?force=true`, { sha: SHA, force: false })).toBeNull()
    expect(pass('POST', '/graphql?query=mutation{x}', { query: 'query { viewer { login } }' })).toBeNull()
    expect(pass('POST', '/user/repos?visibility=public', { name: 'w', private: true })).toBeNull()
  })

  test('never overwrites teammates’ saves', () => {
    for (const b of [{ sha: SHA, force: true }, { sha: SHA, force: 0 }, { sha: SHA, force: '' }, { sha: SHA }, 'not json', { sha: 1, force: false }])
      expect(pass('PATCH', `${base}/git/refs/heads/main`, b)).toBeNull()
  })

  test('never writes GitHub’s own automation files, or folders that could hold them', () => {
    const tree = (e: object) => pass('POST', `${base}/git/trees`, { tree: [e] })
    // a .github folder anywhere: a folder from deeper down can become the top of a later save (base_tree)
    for (const path of ['.github/workflows/x.yml', '.GitHub/workflows/x.yml', '.github', './.github/x', '/.github/x', 'a/../.github/x', 'a//b', '', 'x/.github/workflows/a.yml', 'x/y/.GITHUB/a'])
      expect([path, tree({ path, mode: '100644', type: 'blob', content: 'x' })]).toEqual([path, null])
    // names that some computers read as .git or .github, and git's own setting files
    for (const path of ['git~1::$INDEX_ALLOCATION/hooks/post-checkout', 'GITHUB~1::$INDEX_ALLOCATION/workflows/x.yml', 'GIT~1.x/config', 'a:b', 'x<y', 'x>y', 'x"y', 'x|y', 'x?y', 'x*y', 'x\u0001y', '.devcontainer/devcontainer.json', '.devcontainer.json', 'x/.devcontainer/a.json', '.DevContainer/x'])
      expect([path, tree({ path, mode: '100644', type: 'blob', content: 'x' })]).toEqual([path, null])
    for (const path of ['GIT~1/config', 'git~2/x', 'GITHUB~1/workflows/x.yml', '.git./config', '.git /config', '.g\u200cit/config', '.gi\ufefft/x', 'a\u200b/b', '.gitmodules', 'x/.gitattributes', '.gitignore'])
      expect([path, tree({ path, mode: '100644', type: 'blob', content: 'x' })]).toEqual([path, null])
    for (const path of ['teams/ENG/issues/01J.md', 'people/ana.json', 'teams/git/notes.md', 'teams/ENG/team.json', 'teams/my.git.notes', 'sprawniej.json', 'assets/0123456789abcdef01234567.png', 'inbox/ana/x.json', 'state/ana.json', 'builtin-statuses/todo.json'])
      expect([path, tree({ path, mode: '100644', type: 'blob', content: 'x' }) !== null]).toEqual([path, true])
    // anything else at the top: GitHub, a codespace or an existing workflow may run it
    for (const path of ['package.json', '.vscode/tasks.json', 'Makefile', 'scripts/check.sh', 'action.yml', '_config.yml', 'issues/ENG-12.md', 'Teams/x.md', 'sprawniej.json/x'])
      expect([path, tree({ path, mode: '100644', type: 'blob', content: 'x' })]).toEqual([path, null])
    // a big save (a long time offline, a change to many issues) still goes in one piece
    const many = Array.from({ length: 5000 }, (_, i) => ({ path: `teams/ENG/issues/${i}.md`, mode: '100644', type: 'blob', content: 'x' }))
    expect(pass('POST', `${base}/git/trees`, { tree: many })).not.toBeNull()
    expect(tree({ path: 'x', mode: '040000', type: 'tree', sha: SHA })).toBeNull()
    expect(tree({ path: 'x', mode: '100755', type: 'blob', content: 'x' })).toBeNull()
    expect(tree({ path: 'x', mode: '120000', type: 'blob', content: '/etc' })).toBeNull()
    expect(pass('POST', `${base}/git/trees`, {})).toBeNull()
  })

  test('new workspaces are private, and nothing else about them can be chosen', () => {
    const repo = { name: 'workspace-sprawniej-w', private: true, description: 'Sprawniej workspace', has_issues: false, has_wiki: false, has_projects: false, auto_init: false }
    expect(passed('POST', '/user/repos', repo)?.path).toBe('/user/repos')
    expect(passed('POST', '/orgs/acme/repos', repo)?.path).toBe('/orgs/acme/repos')
    expect(pass('POST', '/user/repos', { name: 'a' })).toBeNull()
    expect(pass('POST', '/orgs/acme/repos', { ...repo, private: false })).toBeNull()
    expect(pass('POST', '/orgs/acme/repos', { ...repo, visibility: 'public' })).toBeNull()
    // names GitHub gives a meaning of its own: the organization's profile, a website, the account's own page
    // only the names Sprawniej gives (workspace-sprawniej-<letters, digits, dashes>), so none GitHub gives a meaning of
    // its own (the organization's profile, a website, the account's own page), however GitHub reads them
    for (const name of ['.github', '.github-private', '.anything', 'acme.github.io', 'ACME.GitHub.IO', 'acme', 'ACME', 'w', 'workspace-sprawniej-', 'workspace-sprawniej-a.github.io', 'workspace-sprawniej-a.git', 'workspace-sprawniej-a ', ' workspace-sprawniej-a', 'Workspace-Sprawniej-A', `workspace-sprawniej-${'a'.repeat(81)}`])
      expect([name, pass('POST', '/orgs/acme/repos', { ...repo, name })]).toEqual([name, null])
    for (const name of ['.github', 'ana.github.io', 'ana', 'ana.github.io.git']) expect([name, pass('POST', '/user/repos', { ...repo, name })]).toEqual([name, null])
    expect(passed('POST', '/orgs/acme/repos', { ...repo, name: 'workspace-sprawniej-acme-studio-2' })).not.toBeNull()
  })

  test('access is given only as Sprawniej gives it', () => {
    expect(passed('PUT', `${base}/collaborators/ben`, { permission: 'push' })?.checks).toEqual([{ kind: 'workspace', repo: 'acme/workspace-sprawniej-web' }])
    expect(pass('PUT', `${base}/collaborators/ben`, { permission: 'admin' })).toBeNull()
    expect(pass('PUT', `${base}/collaborators/ben`, {})).toBeNull()
  })

  test('nothing about who is in an organization or its teams, and no moving a workspace', () => {
    const no: [string, string, unknown?][] = [
      ['PUT', '/orgs/acme/teams/t/repos/acme/workspace-sprawniej-web', { permission: 'push' }],
      ['PUT', '/orgs/acme/teams/t/memberships/ben', { role: 'member' }],
      ['POST', '/orgs/acme/teams', { name: 'w', privacy: 'closed' }],
      ['POST', '/orgs/acme/invitations', { invitee_id: 7, role: 'direct_member' }],
      ['DELETE', '/orgs/acme/invitations/4'],
      ['PUT', '/orgs/acme/memberships/ben', { role: 'admin' }],
      ['DELETE', '/orgs/acme/memberships/ben'],
      ['POST', `${base}/transfer`, { new_owner: 'acme' }],
      ['GET', '/orgs/acme/members'],
      ['GET', '/orgs/acme/invitations'],
    ]
    for (const [m, p, b] of no) expect([m, p, pass(m, p, b)]).toEqual([m, p, null])
  })

  test('a repository’s details are read only for a workspace, or an empty repository becoming one', () => {
    expect(passed('GET', base)?.checks).toEqual([{ kind: 'readable', repo: 'acme/workspace-sprawniej-web' }])
  })

  test('the lists of repositories and invitations are cut down to workspaces, and accepting an invitation is checked first', () => {
    const repos = '/user/repos?per_page=100&page=1&sort=updated&affiliation=owner,collaborator,organization_member'
    expect(passed('GET', repos)?.keep).toBe('workspaces')
    expect(passed('GET', '/user/repository_invitations?per_page=100')?.keep).toBe('invitations')
    expect(passed('GET', '/user/orgs?per_page=100')?.keep).toBeUndefined()
    expect(passed('PATCH', '/user/repository_invitations/42')?.checks).toEqual([{ kind: 'invitation', id: 42 }])
  })

  test('GraphQL: only the questions Sprawniej asks, about a workspace', () => {
    const vars = { owner: 'acme', name: 'workspace-sprawniej-web' }
    const blobs = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { b0: object(oid: "${SHA}") { ... on Blob { text isBinary isTruncated } }\nb1: object(oid: "${'b'.repeat(40)}") { ... on Blob { text isBinary isTruncated } } } }`
    expect(passed('POST', '/graphql', { query: blobs, variables: vars })?.checks).toEqual([{ kind: 'workspace', repo: 'acme/workspace-sprawniej-web' }])
    for (const query of [
      'query { viewer { login } }',
      'query { viewer { gists(privacy: ALL) { nodes { files { text } } } } }',
      blobs.replace('text isBinary', 'text isBinary } } viewer { email } x: object(oid: "1") { ... on Blob { text'),
      'mutation { deleteIssue }',
      'subscription { x }',
    ])
      expect(pass('POST', '/graphql', { query, variables: vars })).toBeNull()
    expect(pass('POST', '/graphql', { query: blobs, variables: { ...vars, extra: 1 } })).toBeNull()
    // the names go into the address the workspace is checked at
    for (const name of ['secret/../../acme/workspace-sprawniej-web', '..', 'a b', ''])
      expect([name, pass('POST', '/graphql', { query: blobs, variables: { owner: 'victim', name } })]).toEqual([name, null])
    expect(pass('POST', '/graphql', { query: blobs })).toBeNull()
    // the history of a file: the 100 versions Sprawniej asks for
    const HISTORY = `query($owner: String!, $name: String!, $path: String!, $first: Int!) { repository(owner: $owner, name: $name) {
    object(expression: "HEAD") { ... on Commit { history(first: $first, path: $path) { nodes {
      oid committedDate message author { name user { login } } file(path: $path) { object { ... on Blob { text } } }
    } } } } } }`
    expect(pass('POST', '/graphql', { query: HISTORY, variables: { ...vars, path: 'issues/ENG-1.md', first: 100 } })).not.toBeNull()
    expect(pass('POST', '/graphql', { query: HISTORY, variables: { ...vars, path: 'issues/ENG-1.md', first: 100000 } })).toBeNull()
    expect(pass('POST', '/graphql')).toBeNull()
  })
})


describe('Pairings', () => {
  test('the program that made a code can tell when it was used, ended or replaced', () => {
    let now = 0
    const p = new Pairings(memory(), () => now)
    const code = p.newCode('ana')
    expect(p.codeState(code)).toBe('waiting')
    p.useCode(code)
    expect(p.codeState(code)).toBe('used')
    const next = p.newCode('ana')
    const newer = p.newCode('ana')
    expect(p.codeState(next)).toBe('gone')
    now += CODE_LASTS + 1
    expect(p.codeState(newer)).toBe('gone')
  })

  test('a program lets go only of its own code', () => {
    const p = new Pairings(memory())
    const mine = p.newCode('ana')
    const theirs = p.newCode('ana')
    p.dropCode(mine)
    expect(p.codeState(theirs)).toBe('waiting')
    p.dropCode(theirs)
    expect(p.codeState(theirs)).toBe('gone')
  })

  test('a code lets one browser in, once, as the account it was made for', () => {
    const p = new Pairings(memory())
    const code = p.newCode('ana')
    expect(code.length).toBeGreaterThanOrEqual(22)
    expect(p.useCode(code)).toBe('ana')
    expect(p.useCode(code)).toBeNull()
  })

  test('a code stops working after ten minutes and when there is a newer one; wrong tries don’t end it', () => {
    let now = 0
    const p = new Pairings(memory(), () => now)
    const old = p.newCode('ana')
    const code = p.newCode('ana')
    expect(p.useCode(old)).toBeNull()
    now = CODE_LASTS + 1
    expect(p.useCode(code)).toBeNull()
    const next = p.newCode('ana')
    for (let i = 0; i < 50; i++) expect(p.useCode('wrong')).toBeNull()
    expect(p.useCode(next)).toBe('ana')
  })

  test('no code made yet: nothing gets in', () => {
    expect(new Pairings(memory()).useCode('')).toBeNull()
  })

  test('the code lives in the file, so forgetting everything ends it too', () => {
    const store = memory()
    const p = new Pairings(store)
    const code = p.newCode('ana')
    store.state = { browsers: [] }
    expect(p.useCode(code)).toBeNull()
  })

  test('a browser is found by its secret’s id and page, and can be removed', async () => {
    const store = memory()
    const secret = new Pairings(store).add('ana', APP)
    expect(secret.length).toBeGreaterThanOrEqual(43)
    const id = await keyId(secret)
    const again = new Pairings(store)
    expect(again.find(id, APP)?.login).toBe('ana')
    expect(again.find(id, 'https://other.example')).toBeUndefined()
    expect(again.find('nope', APP)).toBeUndefined()
    again.remove(id)
    expect(new Pairings(store).find(id, APP)).toBeUndefined()
  })

  test('a browser unused for a month is forgotten; using it now and then keeps it', async () => {
    let now = 0
    const store = memory()
    const p = new Pairings(store, () => now)
    const kept = await keyId(p.add('ana', APP))
    const idle = await keyId(p.add('ana', APP))
    now = EXPIRES - 60_000
    p.touch(kept)
    now = EXPIRES + 60_000
    expect(p.find(kept, APP)).toBeDefined()
    expect(p.find(idle, APP)).toBeUndefined()
    expect(p.count).toBe(1)
  })

  test('using a browser writes the file at most once an hour', async () => {
    let now = 0
    const store = memory()
    const p = new Pairings(store, () => now)
    const id = await keyId(p.add('ana', APP))
    const before = store.saves
    for (let i = 0; i < 50; i++) {
      now += 60_000
      p.touch(id)
    }
    expect(store.saves - before).toBeLessThanOrEqual(1)
  })
})

describe('the pairings file', () => {
  let dir: string
  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'sprawniej-store-')), 'cfg')
  })

  test('only the person can read it, and it survives a restart', () => {
    const s = fileStore(dir)
    s.save({ browsers: [{ id: 'i', key: 'k', login: 'ana', origin: APP, at: 'x', used: 'x' }] })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'browsers.json')).mode & 0o777).toBe(0o600)
    expect(fileStore(dir).load().browsers[0].login).toBe('ana')
  })

  test('a folder others could write to is made private', () => {
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o777)
    fileStore(dir).save({ browsers: [] })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  test('a planted link is never written through', () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = join(dir, '..', 'target')
    writeFileSync(target, 'keep')
    symlinkSync(target, join(dir, 'browsers.json.new'))
    fileStore(dir).save({ browsers: [] })
    expect(readFileSync(target, 'utf8')).toBe('keep')
    expect(lstatSync(join(dir, 'browsers.json')).isSymbolicLink()).toBe(false)
  })

  test('nothing there, an older file or a damaged one: no browsers, and no crash', () => {
    expect(fileStore(dir).load()).toEqual({ browsers: [] })
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'browsers.json'), '[{"hash":"x","login":"ana"}]')
    expect(fileStore(dir).load()).toEqual({ browsers: [] })
    writeFileSync(join(dir, 'browsers.json'), '{"browsers": [}')
    expect(fileStore(dir).load()).toEqual({ browsers: [] })
  })

  test('clear forgets everything, also what a crash left half written', () => {
    const s = fileStore(dir)
    s.save({ browsers: [{ id: 'i', key: 'k', login: 'ana', origin: APP, at: 'x', used: 'x' }], code: { hash: 'h', login: 'ana', until: 1 } })
    writeFileSync(join(dir, 'browsers.json.0123abcd'), '{"browsers":[{"key":"SECRET"}]}')
    s.clear()
    expect(fileStore(dir).load()).toEqual({ browsers: [] })
    expect(readdirSync(dir).filter((f) => f.startsWith('browsers.json'))).toEqual([])
  })

  test('a file others could read is made private as soon as it is read', () => {
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o755)
    writeFileSync(join(dir, 'browsers.json'), '{"browsers":[]}', { mode: 0o644 })
    chmodSync(join(dir, 'browsers.json'), 0o644)
    fileStore(dir).load()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'browsers.json')).mode & 0o777).toBe(0o600)
  })

  test('a folder or file that is a link, someone else’s or open to others is never read or written', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'sprawniej-elsewhere-'))
    writeFileSync(join(elsewhere, 'browsers.json'), json({ browsers: [{ id: 'i', key: 'PLANTED', login: 'mallory', origin: APP, at: 'x', used: 'x' }] }))
    mkdirSync(join(dir, '..'), { recursive: true })
    symlinkSync(elsewhere, dir)
    const linked = fileStore(dir)
    expect(linked.problem()).toContain(dir)
    expect(linked.load()).toEqual({ browsers: [] })
    expect(() => linked.save({ browsers: [] })).toThrow()
    expect(readFileSync(join(elsewhere, 'browsers.json'), 'utf8')).toContain('PLANTED')

    const other = join(mkdtempSync(join(tmpdir(), 'sprawniej-store-')), 'cfg')
    mkdirSync(other, { mode: 0o700 })
    symlinkSync(join(elsewhere, 'browsers.json'), join(other, 'browsers.json'))
    expect(fileStore(other).load()).toEqual({ browsers: [] })
    expect(fileStore(other).problem()).toBeTruthy()
  })

  test('a folder made by someone else is refused', () => {
    const s = fileStore(dir, { uid: () => 12345 })
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'browsers.json'), json({ browsers: [{ id: 'i', key: 'k', login: 'ana', origin: APP, at: 'x', used: 'x' }] }), { mode: 0o600 })
    expect(s.problem()).toBeTruthy()
    expect(s.load()).toEqual({ browsers: [] })
  })

  test('two programs changing it at once lose nothing', async () => {
    const script = join(dir, '..', 'add.ts')
    writeFileSync(
      script,
      `import { Pairings } from ${json(join(import.meta.dir, '../pairings.ts'))}
import { fileStore } from ${json(join(import.meta.dir, '../store.ts'))}
const p = new Pairings(fileStore(${json(dir)}))
for (let i = 0; i < 25; i++) p.add('ana' + process.argv[2], 'o')
`,
    )
    await Promise.all(Array.from({ length: 6 }, (_, i) => Bun.spawn([process.execPath, script, String(i)]).exited))
    expect(fileStore(dir).load().browsers).toHaveLength(150)
  })

  test('forgetting everything while another program saves leaves nothing behind', async () => {
    const script = join(dir, '..', 'add.ts')
    writeFileSync(
      script,
      `import { Pairings } from ${json(join(import.meta.dir, '../pairings.ts'))}
import { fileStore } from ${json(join(import.meta.dir, '../store.ts'))}
const p = new Pairings(fileStore(${json(dir)}))
for (let i = 0; i < 40; i++) p.add('ana', 'o')
`,
    )
    const adding = Bun.spawn([process.execPath, script]).exited
    const s = fileStore(dir)
    for (let i = 0; i < 40; i++) {
      s.clear()
      await Bun.sleep(1)
    }
    await adding
    s.clear()
    expect(readdirSync(dir).filter((f) => f.startsWith('browsers.json'))).toEqual([])
  })

  test('a lock whose program has made it but not yet written its name in full is waited for, not taken over', () => {
    // the name file exists from the moment it is made, and is empty (or half written) until the write lands
    for (const half of ['', '4', '4 ', `${process.pid}`, ' x']) {
      rmSync(join(dir, 'lock'), { recursive: true, force: true })
      mkdirSync(join(dir, 'lock'), { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, 'lock', 'owner'), half, { mode: 0o600 })
      let took = ''
      try {
        new Pairings(fileStore(dir, { wait: 50 })).add('ana', APP)
        took = 'taken over'
      } catch (e) {
        took = (e as Error).message
      }
      expect([half, took]).toEqual([half, expect.stringMatching(/busy/)])
      expect(existsSync(join(dir, 'browsers.json'))).toBe(false)
    }
    // still nobody named in full after a while: a program that stopped halfway, so it is taken over
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'lock'), old, old)
    new Pairings(fileStore(dir, { wait: 50 })).add('ana', APP)
    expect(existsSync(join(dir, 'browsers.json'))).toBe(true)
  })

  test('a lock held by a program that is still running is never taken over: after a while it says so', () => {
    mkdirSync(join(dir, 'lock'), { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'lock', 'owner'), `${process.pid} someone-else`)
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'lock'), old, old)
    const started = Date.now()
    expect(() => new Pairings(fileStore(dir, { wait: 300 })).add('ana', APP)).toThrow(/busy/)
    expect(Date.now() - started).toBeGreaterThanOrEqual(300)
    expect(readFileSync(join(dir, 'lock', 'owner'), 'utf8')).toBe(`${process.pid} someone-else`)
    expect(existsSync(join(dir, 'browsers.json'))).toBe(false)
  })

  test('a lock whose program has ended is taken over at once', () => {
    const ended = Bun.spawnSync([process.execPath, '-e', 'console.log(process.pid)']).stdout.toString().trim()
    mkdirSync(join(dir, 'lock'), { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'lock', 'owner'), `${ended} gone`)
    const started = Date.now()
    new Pairings(fileStore(dir, { wait: 5000 })).add('ana', APP)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(existsSync(join(dir, 'lock'))).toBe(false)
  })

  test('programs that find the same left over lock at once take it over one at a time, without errors', async () => {
    const worker = join(dir, '..', 'worker.ts')
    writeFileSync(
      worker,
      `import { fileStore } from ${json(join(import.meta.dir, '../store.ts'))}
import { readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [d, at] = [process.argv[2], Number(process.argv[3])]
const s = fileStore(d, { wait: 4000 })
while (Date.now() < at) {}
s.lock!(() => {
  writeFileSync(join(d, 'inside.' + process.pid), '')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)
  if (readdirSync(d).some((f) => f.startsWith('inside.') && f !== 'inside.' + process.pid)) console.log('TWO INSIDE')
  rmSync(join(d, 'inside.' + process.pid))
})
`,
    )
    const ended = Bun.spawnSync([process.execPath, '-e', 'console.log(process.pid)']).stdout.toString().trim()
    const problems: string[] = []
    for (let t = 0; t < 25; t++) {
      const d = join(dir, `t${t}`)
      mkdirSync(join(d, 'lock'), { recursive: true, mode: 0o700 })
      writeFileSync(join(d, 'lock', 'owner'), `${ended} gone`)
      const at = Date.now() + 300
      const ps = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, worker, d, String(at)], { stdout: 'pipe', stderr: 'pipe' }))
      for (const p of ps) {
        const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text())
        if ((await p.exited) !== 0 || out.trim()) problems.push(out.trim() || 'failed')
      }
    }
    expect(problems).toEqual([])
  }, 60_000)

  test('a program lets go only of its own lock', () => {
    const store = fileStore(dir)
    store.lock!(() => {
      // taken from it meanwhile (it was too slow)
      rmSync(join(dir, 'lock'), { recursive: true })
      mkdirSync(join(dir, 'lock'))
      writeFileSync(join(dir, 'lock', 'owner'), `${process.pid} the-other`)
    })
    expect(readFileSync(join(dir, 'lock', 'owner'), 'utf8')).toBe(`${process.pid} the-other`)
  })

  test('a lock left by a program that crashed is taken over, and what it half wrote is swept', () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    mkdirSync(join(dir, 'lock'))
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'lock'), old, old)
    writeFileSync(join(dir, 'browsers.json.0123abcd'), '{"browsers":[{"key":"SECRET"}]}')
    const started = Date.now()
    new Pairings(fileStore(dir)).add('ana', APP)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(fileStore(dir).load().browsers).toHaveLength(1)
    expect(readdirSync(dir).sort()).toEqual(['browsers.json'])
  })
})

describe('the connect link', () => {
  test('is only shown, never opened: the browser it would open may not be the one Sprawniej is in', () => {
    const root = join(import.meta.dir, '..')
    const sources = readdirSync(root).filter((f) => f.endsWith('.ts') || f === 'gh-sprawniej')
    expect(sources).toContain('main.ts')
    const opening = sources.filter((f) => /osascript|xdg-open|Start-Process|open location|['"]\.\/open\.ts['"]/.test(readFileSync(join(root, f), 'utf8')))
    expect(opening).toEqual([])
  })
})

describe('connector', () => {
  test('passes a sealed request on with gh’s key, seals the answer, and never shows the key', async () => {
    const secret = ana()
    const { res, sealed, outer } = await call('/github/user', { secret })
    expect(sealed).toBe(true)
    expect(res.status).toBe(200)
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/user', auth: 'Bearer gho_ana' })
    expect(seen[0].headers.get('x-sprawniej-connector')).toBeNull()
    expect(seen[0].headers.get('origin')).toBeNull()
    const all = (await res.text()) + json([...res.headers]) + (await outer.clone().text()) + json([...outer.headers])
    expect(all).not.toContain('gho_ana')
    expect(res.headers.get('etag')).toBe('W/"1"')
    expect(res.headers.get('x-oauth-scopes')).toBe('repo, read:org')
    expect(res.headers.get('set-cookie')).toBeNull()
    // the outside shows nothing of GitHub's answer
    expect(outer.headers.get('access-control-allow-origin')).toBe(APP)
    expect(outer.headers.get('etag')).toBeNull()
    expect(outer.headers.get('set-cookie')).toBeNull()
    expect(await outer.text()).not.toContain('ana')
  })

  test('GitHub gets the headers Sprawniej always sends, whatever the page asks for', async () => {
    const secret = ana()
    await call('/github/user', { secret, headers: { Accept: 'application/vnd.github.raw', 'X-GitHub-Api-Version': '1999-01-01', 'If-None-Match': 'W/"9"', Cookie: 'a=b' } })
    expect(seen[0].headers.get('accept')).toBe('application/vnd.github+json')
    expect(seen[0].headers.get('x-github-api-version')).toBe('2022-11-28')
    expect(seen[0].headers.get('if-none-match')).toBe('W/"9"')
    expect(seen[0].headers.get('cookie')).toBeNull()
    await call(`/github${base}/git/refs/heads/main`, { secret, method: 'PATCH', body: json({ sha: SHA, force: false }), headers: { 'Content-Type': 'text/plain' } })
    expect(writes()[0].headers.get('content-type')).toBe('application/json')
  })

  test('GitHub’s short-lived clone key never reaches the page, however deep and whatever the answer says it is', async () => {
    const secret = ana()
    fake.answer = () => Response.json({ full_name: 'acme/w', temp_clone_token: 'CLONE', permissions: { push: true }, parent: { temp_clone_token: 'CLONE2' } })
    const body = await (await call(`/github${base}`, { secret })).res.text()
    expect(body).not.toContain('CLONE')
    expect(JSON.parse(body)).toEqual({ full_name: 'acme/w', permissions: { push: true }, parent: {} })
    fake.answer = () => Response.json([{ id: 1, repository: { name: 'workspace-sprawniej-web', temp_clone_token: 'CLONE3' } }])
    expect(await (await call('/github/user/repository_invitations?per_page=100', { secret })).res.text()).not.toContain('CLONE')
    fake.answer = () => new Response('{"temp_clone_token":"CLONE4"}', { headers: { 'Content-Type': 'text/plain' } })
    expect(await (await call(`/github${base}`, { secret })).res.text()).not.toContain('CLONE')
    // written with an escape, as JSON allows
    fake.answer = () => new Response('{"\\u0074emp_clone_token":"CLONE6","x":1}', { headers: { 'Content-Type': 'application/json' } })
    const escaped = await (await call(`/github${base}`, { secret })).res.text()
    expect(escaped).not.toContain('CLONE')
    expect(JSON.parse(escaped)).toEqual({ x: 1 })
    fake.answer = () => new Response('not json "temp_clone_token" CLONE5', { headers: { 'Content-Type': 'text/plain' } })
    const odd = (await call(`/github${base}`, { secret })).res
    expect(odd.ok).toBe(false)
    expect(await odd.text()).not.toContain('CLONE')
  })

  test('the name of the clone key in someone’s text is only text', async () => {
    const secret = ana()
    const said = { full_name: 'acme/w', description: 'We never share temp_clone_token here', nested: [{ message: 'temp_clone_token' }] }
    fake.answer = () => Response.json(said)
    const { res } = await call(`/github${base}`, { secret })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(said)
  })

  test('an answer with no type still reaches the page as it was', async () => {
    const secret = ana()
    fake.answer = () => new Response(new Uint8Array([1, 2, 3]))
    const { res, sealed } = await call(`/github${base}`, { secret })
    expect(sealed).toBe(true)
    expect(res.status).toBe(200)
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3])
  })

  test('other pages, and no page at all, get nothing', async () => {
    const secret = ana()
    for (const Origin of ['https://evil.example', 'null', '']) {
      const { res } = await call('/github/user', { secret, outer: { Origin } })
      expect(res.status).toBe(403)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
    expect(seen).toHaveLength(0)
  })

  test('a web address pointed at this computer gets nothing (DNS rebinding)', async () => {
    const { res } = await call('/github/user', { secret: ana(), outer: { Host: `evil.example:${local.port}` } })
    expect(res.status).toBe(403)
    expect(seen).toHaveLength(0)
  })

  test('a request that isn’t sealed, or from an unknown browser, is told to connect again', async () => {
    const secret = ana()
    const plain = (await call('/github/user', { headers: { [CONNECTOR_HEADER]: `${await keyId(secret)}.n` } })).res
    expect(plain.status).toBe(401)
    expect(refusedAs(plain)).toBe('not-paired')
    const unknown = (await call('/github/user', { secret: 'guess', boot: 'x' })).res
    expect(unknown.status).toBe(401)
    expect(refusedAs(unknown)).toBe('not-paired')
    expect(seen).toHaveLength(0)
  })

  test('a sealed request works once, for a minute, for this start of the connector, unchanged', async () => {
    const secret = ana()
    const boot = await bootOf(secret)
    expect((await call('/github/user', { secret, boot, nonce: 'once' })).res.status).toBe(200)
    const again = [
      await call('/github/user', { secret, boot, nonce: 'once' }),
      await call('/github/user', { secret, boot, at: Date.now() - WINDOW - 5000 }),
      await call('/github/user', { secret, boot, at: Date.now() + WINDOW + 5000 }),
      await call('/github/user', { secret, boot, tamper: true }),
      await call('/github/user', { secret, boot: 'an-older-start' }),
    ]
    for (const { res, sealed } of again) {
      expect(sealed).toBe(false)
      expect(res.status).toBe(409)
      // "say hello again": the page starts over with a new seal; a stranger can't read anything into it
      expect(refusedAs(res)).toBe('hello')
      expect(res.headers.get(PROOF_HEADER)).toBeNull()
    }
    expect(seen).toHaveLength(1)
  })

  test('copies of one request sent at once: only one gets through', async () => {
    const secret = ana()
    const boot = await bootOf(secret)
    const { header, body } = await sealRequest(secret, boot, { method: 'GET', path: '/github/user' })
    const all = await Promise.all(Array.from({ length: 20 }, () => sealedTo(body, header)))
    expect(all.filter((r) => r.status === 200)).toHaveLength(1)
    expect(seen).toHaveLength(1)
  })

  test('a request seen long ago still works only once, also after the computer’s clock was set back', async () => {
    const secret = ana()
    const boot = await bootOf(secret)
    const first = await sealRequest(secret, boot, { method: 'GET', path: '/github/user' })
    expect((await sealedTo(first.body.slice(), first.header)).status).toBe(200)
    const [now, tick] = [Date.now, performance.now.bind(performance)]
    try {
      // minutes later, by both clocks: another request lets the connector tidy up what it noted
      Date.now = () => now() + 5 * WINDOW
      performance.now = () => tick() + 5 * WINDOW
      expect((await call('/github/user', { secret, boot })).res.status).toBe(200)
      // then the clock is set back to when the first was sealed, and someone sends it again
      Date.now = () => now()
      expect(refusedAs(await sealedTo(first.body.slice(), first.header))).toBe('hello')
    } finally {
      Date.now = now
      performance.now = tick
    }
    expect(seen).toHaveLength(2)
  })

  test('after a restart, requests sealed for the last start are refused', async () => {
    const secret = ana()
    const boot = await bootOf(secret)
    const { header, body } = await sealRequest(secret, boot, { method: 'GET', path: '/github/user' })
    restart()
    const res = await sealedTo(body, header)
    expect(refusedAs(res)).toBe('hello')
    expect(seen).toHaveLength(0)
    expect(await bootOf(secret)).not.toBe(boot)
  })

  test('hello: a known browser learns which start this is, signed; a stranger doesn’t', async () => {
    const secret = ana()
    const { res, nonce } = await hello(secret)
    expect(res.status).toBe(200)
    const { boot, protocol } = (await res.json()) as { boot: string; protocol: number }
    expect(protocol).toBe(PROTOCOL)
    expect(res.headers.get(PROOF_HEADER)).toBe(await helloMac(secret, nonce, boot, PROTOCOL))
    const unknown = (await hello('not-a-pairing')).res
    expect(unknown.status).toBe(401)
    expect(refusedAs(unknown)).toBe('not-paired')
    const bad = await fetch(`http://127.0.0.1:${local.port}/hello`, { method: 'POST', headers: { Origin: APP, [CONNECTOR_HEADER]: 'nonsense' } })
    expect(bad.status).toBe(401)
    const other = await fetch(`http://127.0.0.1:${local.port}/hello`, { method: 'POST', headers: { Origin: 'https://evil.example', [CONNECTOR_HEADER]: `${await keyId(secret)}.n` } })
    expect(other.status).toBe(403)
    expect(seen).toHaveLength(0)
  })

  test('hello: a page older than the connector works with is told so, and a newer one is answered', async () => {
    const secret = ana()
    const helloAs = async (version?: string) =>
      fetch(`http://127.0.0.1:${local.port}/hello`, {
        method: 'POST',
        headers: { Origin: APP, [CONNECTOR_HEADER]: `${await keyId(secret)}.n`, ...(version === undefined ? {} : { [PROTOCOL_HEADER]: version }) },
      })
    for (const old of [undefined, '', String(OLDEST_PAGE - 1), 'x', '1.5', '-1', '1e3']) {
      const res = await helloAs(old)
      expect([old, res.status, refusedAs(res)]).toEqual([old, 426, 'page-too-old'])
      expect(res.headers.get(PROOF_HEADER)).toBeNull()
    }
    for (const fine of [String(OLDEST_PAGE), String(PROTOCOL), String(PROTOCOL + 5)]) expect([fine, (await helloAs(fine)).status]).toEqual([fine, 200])
    // a stranger still only learns it isn't connected, whatever version it says
    const stranger = await fetch(`http://127.0.0.1:${local.port}/hello`, { method: 'POST', headers: { Origin: APP, [CONNECTOR_HEADER]: 'nobody.n', [PROTOCOL_HEADER]: '0' } })
    expect(refusedAs(stranger)).toBe('not-paired')
    expect(seen).toHaveLength(0)
  })

  test('connecting reads only a small body, and nothing at all when it is too big', async () => {
    let pulled = 0
    const huge = new ReadableStream({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(64 * 1024))
        if (pulled > 2000) c.close()
      },
    })
    const big = await fetch(`http://127.0.0.1:${local.port}/pair`, { method: 'POST', headers: { Origin: APP }, body: json({ code: 'x'.repeat(10_000) }) })
    expect(big.status).toBe(413)
    // no size given: not read either (the connection is left, so this goes last)
    const res = await fetch(`http://127.0.0.1:${local.port}/pair`, { method: 'POST', headers: { Origin: APP, 'Content-Type': 'application/json' }, body: huge, duplex: 'half', keepalive: false } as RequestInit)
    expect(res.status).toBe(413)
    expect(pulled).toBeLessThan(1000)
  })

  test('refusals are sealed too, so the page can tell them from a stranger', async () => {
    const secret = ana()
    const { res, sealed } = await call(`/github${base}`, { method: 'DELETE', secret })
    expect(sealed).toBe(true)
    expect(res.status).toBe(403)
    expect(res.headers.get(CONNECTOR_HEADER)).toBe('refused')
    expect(seen).toHaveLength(0)
  })

  test('the list of repositories has only workspaces, and empty repositories named as one: no other name reaches the page', async () => {
    const secret = ana()
    world.notWorkspace.add('acme/workspace-sprawniej-old')
    world.empty.add('acme/workspace-sprawniej-new')
    world.missing.add('acme/workspace-sprawniej-gone')
    const listed = ['acme/prod', 'ana/secret-plans', 'acme/workspace-sprawniej-web', 'acme/workspace-sprawniej-old', 'acme/workspace-sprawniej-new', 'acme/Workspace-Sprawniej-Caps', 'acme/workspace-sprawniej-gone']
    fake.answer = (req) => (new URL(req.url).pathname === '/user/repos' ? Response.json(listed.map((r) => repoInfo(r))) : new Response(null, { status: 500 }))
    const { res } = await call(`/github${myRepos(1)}`, { secret })
    expect(res.status).toBe(200)
    const said = await res.text()
    expect((JSON.parse(said) as { full_name: string }[]).map((r) => r.full_name)).toEqual(['acme/workspace-sprawniej-web', 'acme/workspace-sprawniej-new', 'acme/Workspace-Sprawniej-Caps'])
    for (const hidden of ['prod', 'secret-plans', 'sprawniej-old', 'sprawniej-gone']) expect([hidden, said.includes(hidden)]).toEqual([hidden, false])
    // asked of GitHub in one go, and only about the ones named as workspaces
    const asked = seen.filter((s) => s.path === '/graphql')
    expect(asked).toHaveLength(1)
    expect(asked[0].body).not.toContain('secret-plans')
  })

  test('every page of repositories is read at once, so a workspace further down is found too', async () => {
    const secret = ana()
    fake.answer = (req) => {
      const page = new URL(req.url).searchParams.get('page')
      if (page === '1') return Response.json(Array.from({ length: 100 }, (_, i) => repoInfo(`acme/other-${i}`)))
      return Response.json(page === '2' ? [repoInfo('acme/workspace-sprawniej-late')] : [])
    }
    const first = (await (await call(`/github${myRepos(1)}`, { secret })).res.json()) as { full_name: string }[]
    expect(first.map((r) => r.full_name)).toEqual(['acme/workspace-sprawniej-late'])
    // a short page is the last one
    expect(seen.filter((s) => s.path.startsWith('/user/repos'))).toHaveLength(2)
    // everything came with the first page
    expect(await (await call(`/github${myRepos(2)}`, { secret })).res.json()).toEqual([])
  })

  test('when GitHub can’t say which repositories are workspaces, none are listed', async () => {
    const secret = ana()
    world.checksDown = true
    fake.answer = () => Response.json([repoInfo('acme/workspace-sprawniej-web'), repoInfo('acme/prod')])
    const { res } = await call(`/github${myRepos(1)}`, { secret })
    expect(res.status).toBe(502)
    expect(await res.text()).not.toContain('acme/')
  })

  test('a repository not named as Sprawniej names workspaces is never asked about, and the page is told it isn’t a workspace', async () => {
    const secret = ana()
    const other = '/repos/acme/prod'
    const save = json({ message: 'm', content: 'e30=', author: { name: 'A', email: 'a@x' }, committer: { name: 'A', email: 'a@x' } })
    const blobs = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { b0: object(oid: "${SHA}") { ... on Blob { text isBinary isTruncated } } } }`
    const asks: [string, string, string?][] = [
      ['GET', other],
      ['GET', `${other}/git/trees/${SHA}?recursive=1`],
      ['GET', `${other}/git/ref/heads/main`],
      ['GET', `${other}/assignees?per_page=100&page=1`],
      ['GET', `${other}/invitations?per_page=100`],
      ['PUT', `${other}/collaborators/ben`, json({ permission: 'push' })],
      ['PUT', `${other}/contents/sprawniej.json`, save],
      ['PATCH', `${other}/git/refs/heads/main`, json({ sha: SHA, force: false })],
      // the beginning alone, or somewhere else in the name
      ['GET', '/repos/acme/workspace-sprawniej-'],
      ['GET', '/repos/acme/my-workspace-sprawniej-web'],
      ['POST', '/graphql', json({ query: blobs, variables: { owner: 'acme', name: 'prod' } })],
    ]
    for (const [method, path, body] of asks) {
      const { res } = await call(`/github${path}`, { method, body, secret })
      expect([method, path, res.status, refusedAs(res)]).toEqual([method, path, 403, 'not-workspace'])
    }
    expect(seen).toEqual([])
    // GitHub's names don't mind capitals
    expect((await call('/github/repos/acme/Workspace-Sprawniej-Web', { secret })).res.status).toBe(200)
  })

  test('only invitations to workspaces are listed, and only those are accepted', async () => {
    const secret = ana()
    const invitation = (id: number, repo: string) => ({ id, repository: repoInfo(repo), inviter: { login: 'ben' } })
    const waiting = [invitation(1, 'acme/workspace-sprawniej-web'), invitation(2, 'acme/prod')]
    fake.answer = (req) => {
      const p = new URL(req.url).pathname
      if (req.method === 'GET' && p === '/user/repository_invitations') return Response.json(waiting)
      return req.method === 'PATCH' ? new Response(null, { status: 204 }) : new Response(null, { status: 500 })
    }
    const listed = await (await call('/github/user/repository_invitations?per_page=100', { secret })).res.text()
    expect((JSON.parse(listed) as { id: number }[]).map((i) => i.id)).toEqual([1])
    expect(listed).not.toContain('prod')
    expect((await call('/github/user/repository_invitations/1', { method: 'PATCH', secret })).res.status).toBe(204)
    for (const id of [2, 3]) {
      const { res } = await call(`/github/user/repository_invitations/${id}`, { method: 'PATCH', secret })
      expect([id, res.status, refusedAs(res)]).toEqual([id, 403, 'not-workspace'])
    }
    expect(writes().map((w) => w.path)).toEqual(['/user/repository_invitations/1'])
  })

  test('writes only to workspaces', async () => {
    const secret = ana()
    world.notWorkspace.add('acme/workspace-sprawniej-prod')
    const body = json({ permission: 'push' })
    const { res } = await call('/github/repos/acme/workspace-sprawniej-prod/collaborators/mallory', { method: 'PUT', body, secret })
    expect(res.status).toBe(403)
    // said apart from a request the connector never passes on, so the page can say why
    expect(refusedAs(res)).toBe('not-workspace')
    expect(writes()).toHaveLength(0)
    expect((await call(`/github${base}/collaborators/ben`, { method: 'PUT', body, secret })).res.status).toBe(200)
    expect(writes()).toHaveLength(1)
  })

  test('the first file only goes into an empty repository', async () => {
    const secret = ana()
    const body = json({ message: 'm', content: 'e30=', author: { name: 'A', email: 'a@x' }, committer: { name: 'A', email: 'a@x' } })
    expect((await call('/github/repos/acme/workspace-sprawniej-prod/contents/sprawniej.json', { method: 'PUT', body, secret })).res.status).toBe(403)
    world.empty.add('acme/workspace-sprawniej-new')
    expect((await call('/github/repos/acme/workspace-sprawniej-new/contents/sprawniej.json', { method: 'PUT', body, secret })).res.status).toBe(200)
    expect(writes()).toHaveLength(1)
  })

  test('a workspace that already has GitHub’s own files keeps saving, as long as a save leaves them as they are', async () => {
    const secret = ana()
    const [now, same, changed, added] = ['1', '2', '3', '4'].map((c) => c.repeat(40))
    const own = [
      { path: '.github', type: 'tree', mode: '040000', sha: 'b'.repeat(40) },
      { path: '.gitignore', type: 'blob', mode: '100644', sha: 'c'.repeat(40) },
    ]
    const data = { path: 'teams', type: 'tree', mode: '040000', sha: 'd'.repeat(40) }
    world.heads.set('acme/workspace-sprawniej-web', now)
    world.tops.set(now, [...own, { ...data, sha: 'e'.repeat(40) }])
    world.tops.set(same, [...own, data])
    world.tops.set(changed, [{ ...own[0], sha: 'f'.repeat(40) }, own[1], data])
    world.tops.set(added, [...own, data, { path: '.devcontainer', type: 'tree', mode: '040000', sha: 'f'.repeat(40) }])
    for (const sha of [same, changed, added]) world.parents.set(sha, now)
    const move = (sha: string) => call(`/github${base}/git/refs/heads/main`, { method: 'PATCH', body: json({ sha, force: false }), secret })
    expect((await move(same)).res.status).toBe(200)
    for (const sha of [changed, added]) {
      const { res } = await move(sha)
      expect(res.status).toBe(403)
      // said apart, so the page can say why
      expect(refusedAs(res)).toBe('not-clean')
    }
    expect(writes()).toHaveLength(1)
  })

  test('only Sprawniej’s own files change at the top of a workspace; anything else there stays as it is', async () => {
    const secret = ana()
    const [now, readme, pkg, tasks] = ['1', '2', '3', '4'].map((c) => c.repeat(40))
    const ours = { path: 'teams', type: 'tree', mode: '040000', sha: 'd'.repeat(40) }
    const kept = { path: 'README.md', type: 'blob', mode: '100644', sha: 'a'.repeat(40) }
    world.heads.set('acme/workspace-sprawniej-web', now)
    world.tops.set(now, [kept, ours])
    world.tops.set(readme, [kept, { ...ours, sha: 'e'.repeat(40) }])
    // files a workflow or a codespace may run: package.json scripts, editor tasks
    world.tops.set(pkg, [kept, ours, { path: 'package.json', type: 'blob', mode: '100644', sha: 'f'.repeat(40) }])
    world.tops.set(tasks, [kept, ours, { path: '.vscode', type: 'tree', mode: '040000', sha: 'f'.repeat(40) }])
    for (const sha of [readme, pkg, tasks]) world.parents.set(sha, now)
    const move = (sha: string) => call(`/github${base}/git/refs/heads/main`, { method: 'PATCH', body: json({ sha, force: false }), secret })
    expect((await move(readme)).res.status).toBe(200)
    for (const sha of [pkg, tasks]) expect([sha, refusedAs((await move(sha)).res)]).toEqual([sha, 'not-clean'])
    expect(writes()).toHaveLength(1)
  })

  test('a save made before someone changed GitHub’s own files is told it is behind, not refused for good', async () => {
    const secret = ana()
    const [before, now, save] = ['1', '2', '3'].map((c) => c.repeat(40))
    const gitignore = { path: '.gitignore', type: 'blob', mode: '100644', sha: 'a'.repeat(40) }
    world.heads.set('acme/workspace-sprawniej-web', now)
    world.tops.set(now, [{ ...gitignore, sha: 'b'.repeat(40) }])
    world.tops.set(save, [gitignore])
    world.parents.set(save, before)
    const { res, sealed } = await call(`/github${base}/git/refs/heads/main`, { method: 'PATCH', body: json({ sha: save, force: false }), secret })
    expect(sealed).toBe(true)
    expect(res.status).toBe(422)
    expect(((await res.json()) as { message: string }).message).toMatch(/fast forward/)
    expect(writes()).toHaveLength(0)
  })

  test('a connector that never gets the port leaves the link of the one that runs alone', () => {
    const code = pairings.newCode('ana')
    connector({ port: local.port!, origins: [APP], pairings, gh: {} as Gh })
    expect(pairings.codeState(code)).toBe('waiting')
  })

  test('a link made before the connector started again doesn’t work', async () => {
    const code = pairings.newCode('ana')
    restart()
    const { res } = await call('/pair', { method: 'POST', body: json({ code }) })
    expect(res.status).toBe(401)
    expect(pairings.count).toBe(0)
  })

  test('a request is read only once its tag shows it comes from the page', async () => {
    const secret = ana()
    const boot = await bootOf(secret)
    const { header } = await sealRequest(secret, boot, { method: 'GET', path: '/github/user' })
    // the pairing's id and a nonce are no secret; a body under them, with a tag that doesn't fit, is never read
    const [id, nonce] = header.split('.')
    let pulled = 0
    const huge = new ReadableStream({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(64 * 1024))
        if (pulled > 2000) c.close()
      },
    })
    const res = await fetch(`http://127.0.0.1:${local.port}${SEALED_PATH}`, {
      method: 'POST',
      headers: { Origin: APP, 'Content-Type': 'application/octet-stream', [CONNECTOR_HEADER]: `${id}.${nonce}.${'a'.repeat(64)}` },
      body: huge,
      duplex: 'half',
      keepalive: false,
    } as RequestInit)
    expect(res.status).toBe(409)
    expect(refusedAs(res)).toBe('hello')
    expect(pulled).toBeLessThan(1000)
    expect(seen).toHaveLength(0)
  })

  test('GitHub sending a request somewhere else is followed only to the same thing at the workspace’s new address', async () => {
    const secret = ana()
    fake.answer = (req) => {
      const p = new URL(req.url).pathname
      if (p === `${base}/assignees`) return new Response(null, { status: 307, headers: { Location: '/repositories/7/collaborators/mallory' } })
      return Response.json([{ login: 'mallory' }])
    }
    const { res } = await call(`/github${base}/assignees?per_page=100&page=1`, { secret })
    expect(res.status).toBe(502)
    expect(seen.some((s) => s.path.includes('mallory'))).toBe(false)
    fake.answer = (req) => (new URL(req.url).pathname === `${base}/assignees` ? new Response(null, { status: 301, headers: { Location: '/repositories/7/assignees?per_page=100&page=1' } }) : Response.json([{ login: 'ben' }]))
    expect(await (await call(`/github${base}/assignees?per_page=100&page=1`, { secret })).res.json()).toEqual([{ login: 'ben' }])
  })

  test('the clone key nested too deep to read is never passed on', async () => {
    const secret = ana()
    const deep = '['.repeat(20_000) + '{"\\u0074emp_clone_token":"CLONE"}' + ']'.repeat(20_000)
    fake.answer = () => new Response(deep, { headers: { 'Content-Type': 'application/json' } })
    const { res } = await call(`/github${base}`, { secret })
    expect(await res.text()).not.toContain('CLONE')
  })

  test('a branch never moves to a version with a .github folder', async () => {
    const secret = ana()
    world.dirty.set('c'.repeat(40), '.github')
    world.dirty.set('e'.repeat(40), 'GITHUB~1')
    const move = (sha: string) => call(`/github${base}/git/refs/heads/main`, { method: 'PATCH', body: json({ sha, force: false }), secret })
    expect((await move('c'.repeat(40))).res.status).toBe(403)
    expect((await move('e'.repeat(40))).res.status).toBe(403)
    expect(writes()).toHaveLength(0)
    expect((await move(SHA)).res.status).toBe(200)
    expect(writes()).toHaveLength(1)
  })

  test('a version too big for GitHub to list whole is never taken as clean', async () => {
    const secret = ana()
    world.truncated.add('d'.repeat(40))
    const { res } = await call(`/github${base}/git/refs/heads/main`, { method: 'PATCH', body: json({ sha: 'd'.repeat(40), force: false }), secret })
    expect(res.status).toBe(403)
    expect(writes()).toHaveLength(0)
  })

  test('a browser keeps the account it was connected as', async () => {
    await call('/github/user', { secret: pairings.add('ben', APP) })
    expect(seen[0].auth).toBe('Bearer gho_ben')
  })

  test('a key gh has renewed is picked up at once', async () => {
    const secret = ana()
    fake.answer = (req) => (req.headers.get('authorization') === 'Bearer gho_new' ? Response.json({}) : Response.json({ message: 'Bad credentials' }, { status: 401 }))
    const gone = (await call('/github/user', { secret })).res
    expect(gone.status).toBe(401)
    expect(gone.headers.get(CONNECTOR_HEADER)).toBe('gh-signed-out')
    fake.tokens.ana = 'gho_new'
    expect((await call('/github/user', { secret })).res.status).toBe(200)
  })

  test('gh signed out', async () => {
    const secret = ana()
    fake.tokens = {}
    const { res, sealed } = await call('/github/user', { secret })
    expect(res.status).toBe(401)
    expect(res.headers.get(CONNECTOR_HEADER)).toBe('gh-signed-out')
    expect(sealed).toBe(true)
  })

  test('“nothing new” stays free, and is sealed', async () => {
    const secret = ana()
    fake.answer = (req) => new Response(null, { status: req.headers.get('if-none-match') === 'W/"1"' ? 304 : 500 })
    const { res, sealed } = await call(`/github${base}/git/ref/heads/main`, { secret, headers: { 'If-None-Match': 'W/"1"' } })
    expect(res.status).toBe(304)
    expect(sealed).toBe(true)
  })

  test('a workspace that moved is followed on GitHub, and the key goes nowhere else', async () => {
    const other: string[] = []
    const elsewhere = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => (other.push(req.url), new Response('x')) })
    let to = '/repositories/7'
    fake.answer = (req) => (new URL(req.url).pathname === base ? new Response(null, { status: 301, headers: { Location: to } }) : Response.json({ full_name: 'new/home' }))
    const secret = ana()
    expect(await (await call(`/github${base}`, { secret })).res.json()).toEqual({ full_name: 'new/home' })
    to = `http://127.0.0.1:${elsewhere.port}/x`
    expect((await call(`/github${base}`, { secret })).res.status).toBe(502)
    expect(other).toEqual([])
    void elsewhere.stop(true)
  })

  test('GitHub out of reach', async () => {
    const secret = ana()
    void github.stop(true)
    const { res, sealed } = await call('/github/user', { secret })
    expect(res.status).toBe(502)
    expect(res.headers.get(CONNECTOR_HEADER)).toBe('unreachable')
    expect(sealed).toBe(true)
  })

  test('connecting a browser with a code, and forgetting it', async () => {
    const pair = (body: string) => call('/pair', { method: 'POST', body })
    expect((await pair(json({ code: 'wrong' }))).res.status).toBe(401)
    for (const odd of ['null', '1', '"x"', '[]', '{', '']) expect((await pair(odd)).res.status).toBe(401)
    const { secret, login } = (await (await pair(json({ code: pairings.newCode('ana') }))).res.json()) as { secret: string; login: string }
    expect(login).toBe('ana')
    expect(paired).toEqual(['ana'])
    expect((await call('/github/user', { secret })).res.status).toBe(200)
    expect((await call('/unpair', { method: 'POST', secret })).res.status).toBe(204)
    expect((await call('/github/user', { secret })).res.status).toBe(401)
  })

  test('forgetting everything while a browser connects leaves it out', async () => {
    let carryOn = () => {}
    const asked = new Promise<void>((done) => {
      const before = fake.tokens
      fake.tokens = new Proxy(before, {
        get: (t, k) => {
          done()
          return new Promise<void>((go) => (carryOn = go)).then(() => t[k as string]) as never
        },
      })
    })
    const pairing = call('/pair', { method: 'POST', body: json({ code: pairings.newCode('ana') }) })
    await asked
    // `gh sprawniej forget` empties the file meanwhile
    mem.state = { browsers: [] }
    carryOn()
    await (await pairing).res.text()
    expect(pairings.count).toBe(0)
  })

  test('connecting needs the account the link was made for to be signed in to gh', async () => {
    fake.tokens = {}
    const { res } = await call('/pair', { method: 'POST', body: json({ code: pairings.newCode('ana') }) })
    expect(res.status).toBe(401)
    expect(res.headers.get(CONNECTOR_HEADER)).toBe('gh-signed-out')
    expect(pairings.count).toBe(0)
  })

  test('answers the browser’s question before a request', async () => {
    const { res } = await call('/github/user', { method: 'OPTIONS' })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('x-sprawniej-connector')
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(PROTOCOL_HEADER.toLowerCase())
    expect(res.headers.get('access-control-allow-methods')).toBe('POST')
  })
})
