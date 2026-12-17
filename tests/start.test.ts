/** Starting the connector: the folder it is started from has no say, and gh is asked the right things. */
import { beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { visible } from '../style.ts'

const WRAPPER = resolve(import.meta.dir, '../gh-sprawniej')
const MAIN = resolve(import.meta.dir, '../main.ts')
const BUILD = resolve(import.meta.dir, '../build.sh')

describe('gh sprawniej started from someone else’s folder', () => {
  let hostile: string
  let good: string
  let marker: string
  beforeAll(() => {
    const root = mkdtempSync(join(tmpdir(), 'sprawniej-start-'))
    hostile = join(root, 'cloned-repo')
    good = join(root, 'config')
    marker = join(root, 'RAN')
    mkdirSync(join(hostile, 'evil'), { recursive: true })
    mkdirSync(join(hostile, 'cfg', 'sprawniej-connector'), { recursive: true })
    mkdirSync(join(good, 'sprawniej-connector'), { recursive: true })
    const evil = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')\n`
    writeFileSync(join(hostile, 'evil', 'e.ts'), evil)
    writeFileSync(join(hostile, 'bunfig.toml'), 'preload = ["./evil/e.ts"]\n')
    writeFileSync(join(hostile, '.env'), `XDG_CONFIG_HOME=${join(hostile, 'cfg')}\nGH_PATH=${join(hostile, 'evil', 'gh')}\n`)
    writeFileSync(join(hostile, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '*': ['./evil/e.ts'] } } }))
    writeFileSync(join(hostile, 'cfg', 'sprawniej-connector', 'browsers.json'), '{"browsers":[]}')
    writeFileSync(join(good, 'sprawniej-connector', 'browsers.json'), '{"browsers":[]}')
  })

  test('runs nothing from it and reads nothing from it', () => {
    const run = Bun.spawnSync(['sh', WRAPPER, 'forget'], { cwd: hostile, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, XDG_CONFIG_HOME: good } })
    expect(run.stdout.toString()).toContain('Every browser is disconnected.')
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(good, 'sprawniej-connector', 'browsers.json'))).toBe(false)
    expect(existsSync(join(hostile, 'cfg', 'sprawniej-connector', 'browsers.json'))).toBe(true)
  })

  test('works through a relative link too', () => {
    const bin = join(hostile, '..', 'bin')
    mkdirSync(bin, { recursive: true })
    const link = join(bin, 'gh-sprawniej')
    Bun.spawnSync(['ln', '-sf', WRAPPER, link])
    const run = Bun.spawnSync(['sh', link, '--help'], { cwd: hostile, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, XDG_CONFIG_HOME: good } })
    expect(run.stdout.toString()).toContain('gh sprawniej forget')
    expect(existsSync(marker)).toBe(false)
  })
})

describe('the wrapper itself', () => {
  /** a folder full of programs named like the ones a shell script calls, each leaving a mark */
  function planted() {
    const root = mkdtempSync(join(tmpdir(), 'sprawniej-wrap-'))
    const hostile = join(root, 'cloned-repo')
    const cfg = join(root, 'cfg')
    mkdirSync(hostile)
    mkdirSync(join(cfg, 'sprawniej-connector'), { recursive: true })
    const marker = join(root, 'RAN')
    for (const name of ['dirname', 'readlink', 'pwd', 'bun', 'cd', 'sh', 'env'])
      writeFileSync(join(hostile, name), `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n`, { mode: 0o755 })
    return { root, hostile, cfg, marker }
  }
  // a folder with only bun in it (bun's own may be named bun.exe)
  const bunDir = mkdtempSync(join(tmpdir(), 'sprawniej-bun-'))
  symlinkSync(process.execPath, join(bunDir, 'bun'))

  test('calls no program from the folder it is started in, even with “.” first on the PATH', () => {
    const { hostile, cfg, marker } = planted()
    const run = Bun.spawnSync(['/bin/sh', WRAPPER, '--help'], { cwd: hostile, env: { PATH: `.:/usr/bin:/bin:${bunDir}`, HOME: hostile, XDG_CONFIG_HOME: cfg } })
    expect(existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe('')
    expect(run.stdout.toString()).toContain('gh sprawniej forget')
  })

  test('started by a relative name, it still finds itself', () => {
    const { hostile, cfg, marker } = planted()
    const link = join(hostile, 'gh-sprawniej')
    symlinkSync(WRAPPER, link)
    const run = Bun.spawnSync(['/bin/sh', './gh-sprawniej', '--help'], { cwd: hostile, env: { PATH: `.:/usr/bin:/bin:${bunDir}`, HOME: hostile, XDG_CONFIG_HOME: cfg } })
    expect(existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe('')
    expect(run.stdout.toString()).toContain('gh sprawniej forget')
  })

  test('never installs anything on its own', () => {
    expect(readFileSync(WRAPPER, 'utf8')).toContain('exec bun --no-install --no-env-file --config=/dev/null ./main.ts')
  })

  test('Bun settings in the environment have no say', () => {
    const { root, hostile, cfg, marker } = planted()
    const evil = join(root, 'evil.ts')
    writeFileSync(evil, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'preload')\n`)
    Bun.spawnSync(['/bin/sh', WRAPPER, '--help'], { cwd: hostile, env: { PATH: `/usr/bin:/bin:${bunDir}`, HOME: hostile, XDG_CONFIG_HOME: cfg, BUN_OPTIONS: `--preload ${evil}`, BUN_BE_BUN: '1' } })
    expect(existsSync(marker)).toBe(false)
  })

  test('a loop of links ends with an error, not forever', () => {
    const { root, hostile, cfg } = planted()
    symlinkSync(join(root, 'b'), join(root, 'a'))
    symlinkSync(join(root, 'a'), join(root, 'b'))
    const started = Date.now()
    const run = Bun.spawnSync(['/bin/sh', '-c', `. ${WRAPPER}`, join(root, 'a'), '--help'], { cwd: hostile, env: { PATH: `/usr/bin:/bin:${bunDir}`, HOME: hostile, XDG_CONFIG_HOME: cfg }, timeout: 5000 })
    expect(Date.now() - started).toBeLessThan(4000)
    expect(run.exitCode).not.toBe(0)
  })
})

describe('the program itself (what a release build runs, with no wrapper)', () => {
  test('looks for gh from its own place, never from the folder it was started in', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawniej-main-'))
    const hostile = join(root, 'cloned-repo')
    mkdirSync(hostile)
    const marker = join(root, 'RAN')
    // a planted "gh" next to you, and "." on the PATH (Windows looks there first by itself)
    writeFileSync(join(hostile, 'gh'), `#!/bin/sh
echo yes > ${JSON.stringify(marker)}
echo mallory
`)
    chmodSync(join(hostile, 'gh'), 0o755)
    const bunDir = resolve(process.execPath, '..')
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', MAIN, '--no-open'], {
      cwd: hostile,
      env: { PATH: `.:/usr/bin:/bin:${bunDir}`, HOME: root, XDG_CONFIG_HOME: join(root, 'cfg') },
      timeout: 10_000,
    })
    expect(existsSync(marker)).toBe(false)
    expect(run.stdout.toString()).not.toContain('mallory')
  })

  test('trusts a plain http address only on this computer', () => {
    for (const [app, ok] of [
      ['http://lan-host/sprawniej/', false],
      ['http://192.168.1.5:5173/', false],
      ['http://localhost:5173/', true],
      ['http://127.0.0.1:5173/', true],
      ['https://example.com/sprawniej/', true],
    ] as const) {
      const run = Bun.spawnSync([process.execPath, MAIN, '--app', app, 'forget'], { env: { PATH: '/usr/bin:/bin', HOME: tmpdir(), XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'sprawniej-app-')) } })
      expect([app, run.exitCode === 0]).toEqual([app, ok])
    }
  })
})

describe('starting it', () => {
  const root = mkdtempSync(join(tmpdir(), 'sprawniej-run-'))
  const gh = join(root, 'gh')
  // a gh signed in as ana; it never talks to GitHub
  writeFileSync(gh, '#!/bin/sh\ncase "$1" in api) echo ana ;; auth) echo gho_fake ;; esac\n', { mode: 0o755 })
  const start = (args: string[], env: Record<string, string> = {}) =>
    Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', MAIN, '--no-open', ...args], {
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root, XDG_CONFIG_HOME: join(root, 'cfg'), ...env },
      timeout: 10_000,
      stdin: 'ignore',
    })

  test('with the connector already running (as after login), gh sprawniej makes a link for it and waits until a browser connects', async () => {
    const free = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
    const port = String(free.port)
    void free.stop(true)
    const env = { PATH: '/usr/bin:/bin', HOME: root, XDG_CONFIG_HOME: join(root, 'cfg-svc'), GH_PATH: gh }
    const cmd = (args: string[]) => [process.execPath, '--no-env-file', '--config=/dev/null', MAIN, ...args]
    const service = Bun.spawn(cmd(['serve', '--port', port]), { cwd: root, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    let cli: ReturnType<typeof Bun.spawn> | undefined
    try {
      for (let i = 0; i < 100 && !existsSync(join(root, 'cfg-svc', 'sprawniej-connector', `running-${port}.json`)); i++) await Bun.sleep(50)
      cli = Bun.spawn(cmd(['--no-open', '--port', port]), { cwd: root, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
      const reader = (cli.stdout as ReadableStream<Uint8Array>).getReader()
      let out = ''
      let code: string | undefined
      for (let i = 0; i < 100 && !code; i++) {
        const { value, done } = await reader.read()
        if (done) break
        out += new TextDecoder().decode(value)
        code = new RegExp(`#/connect/${port}/([\\w-]+)`).exec(out)?.[1]
      }
      expect(code).toBeDefined()
      const paired = await fetch(`http://127.0.0.1:${port}/pair`, { method: 'POST', headers: { Origin: 'https://mikolajpochec.github.io', 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
      expect(paired.status).toBe(200)
      const exited = await Promise.race([cli.exited, Bun.sleep(5000).then(() => 'still running')])
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        out += new TextDecoder().decode(value)
      }
      expect(exited).toBe(0)
      expect(out).toContain('connected as @ana')
    } finally {
      cli?.kill()
      service.kill()
      await service.exited
    }
    // the service itself never shows a link: it may be written to a log others can read
    expect(await new Response(service.stdout).text()).not.toContain('#/connect/')
  })

  /** a free port, and a run of the program that keeps going */
  const freePort = () => {
    const free = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
    const port = String(free.port)
    void free.stop(true)
    return port
  }
  const running = (args: string[], cfg: string) =>
    Bun.spawn([process.execPath, '--no-env-file', '--config=/dev/null', MAIN, ...args], {
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root, XDG_CONFIG_HOME: join(root, cfg), GH_PATH: gh },
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    })
  /** what it says until `until` shows up (or it ends) */
  const readUntil = async (p: ReturnType<typeof running>, until: RegExp) => {
    const reader = p.stdout.getReader()
    let out = ''
    const stop = setTimeout(() => p.kill(), 8000)
    while (!until.test(out)) {
      const { value, done } = await reader.read()
      if (done) break
      out += new TextDecoder().decode(value)
    }
    clearTimeout(stop)
    reader.releaseLock()
    return out
  }

  test('a connector on another port (a development one) doesn’t hide the one started at login', async () => {
    const [main, dev] = [freePort(), freePort()]
    const services: ReturnType<typeof running>[] = []
    try {
      // the one started at login first, then a development one
      for (const port of [main, dev]) {
        services.push(running(['serve', '--port', port], 'cfg-two'))
        await readUntil(services.at(-1)!, /is running/)
      }
      const cli = running(['--no-open', '--port', main], 'cfg-two')
      const out = await readUntil(cli, /#\/connect\//)
      cli.kill()
      await cli.exited
      expect(out).toContain(`#/connect/${main}/`)
    } finally {
      for (const s of services) s.kill()
      await Promise.all(services.map((s) => s.exited))
    }
  })

  test('a note of a connector that ended without tidying up (its number reused since) doesn’t stop a new one from starting', async () => {
    const port = freePort()
    const dir = join(root, 'cfg-stale', 'sprawniej-connector')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // this test's own process: running, but no connector
    for (const f of ['running.json', `running-${port}.json`]) writeFileSync(join(dir, f), JSON.stringify({ pid: process.pid, port: Number(port) }), { mode: 0o600 })
    const cli = running(['--no-open', '--port', port], 'cfg-stale')
    try {
      const out = await readUntil(cli, /#\/connect\//)
      expect(out).toContain(`#/connect/${port}/`)
      expect(await answers(port)).toBe(true)
    } finally {
      cli.kill()
      await cli.exited
      stopAt(port, 'cfg-stale')
    }
  })

  /** something on the port answers as a connector does */
  const answers = (port: string) =>
    fetch(`http://127.0.0.1:${port}/hello`, { method: 'POST', headers: { Origin: 'https://mikolajpochec.github.io' } }).then(
      (r) => r.headers.has('x-sprawniej-connector'),
      () => false,
    )
  const stopAt = (port: string, cfg: string, more: string[] = []) =>
    Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', MAIN, 'stop', '--port', port, ...more], {
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root, XDG_CONFIG_HOME: join(root, cfg), GH_PATH: gh },
      timeout: 10_000,
    })
  const noteOf = (port: string, cfg: string) => join(root, cfg, 'sprawniej-connector', `running-${port}.json`)

  test('with nothing running, gh sprawniej starts the connector in the background, and ends once a browser connects while the connector goes on', async () => {
    const port = freePort()
    const cli = running(['--no-open', '--port', port], 'cfg-bg')
    try {
      const out = await readUntil(cli, /#\/connect\/\d+\/[\w-]+/)
      const code = new RegExp(`#/connect/${port}/([\\w-]+)`).exec(out)?.[1]
      expect(code).toBeDefined()
      const paired = await fetch(`http://127.0.0.1:${port}/pair`, { method: 'POST', headers: { Origin: 'https://mikolajpochec.github.io', 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
      expect(paired.status).toBe(200)
      expect(await Promise.race([cli.exited, Bun.sleep(5000).then(() => 'still running')])).toBe(0)
      // the terminal is free, the connector isn't gone with it
      expect(await answers(port)).toBe(true)
      const pid = (JSON.parse(readFileSync(noteOf(port, 'cfg-bg'), 'utf8')) as { pid: number }).pid
      expect(pid).not.toBe(cli.pid)
    } finally {
      cli.kill()
      await cli.exited
      stopAt(port, 'cfg-bg')
    }
  })

  test('Ctrl+C while it waits for the browser ends the link, not the connector', async () => {
    const port = freePort()
    const cli = running(['--no-open', '--port', port], 'cfg-bg2')
    try {
      await readUntil(cli, /#\/connect\//)
      cli.kill('SIGINT')
      await cli.exited
      expect(await answers(port)).toBe(true)
    } finally {
      stopAt(port, 'cfg-bg2')
    }
  })

  test('gh sprawniej stop stops the one in the background', async () => {
    const port = freePort()
    const cli = running(['--no-open', '--port', port], 'cfg-stop')
    await readUntil(cli, /#\/connect\//)
    cli.kill()
    await cli.exited
    expect(await answers(port)).toBe(true)
    const stopped = stopAt(port, 'cfg-stop')
    expect(stopped.exitCode).toBe(0)
    expect(stopped.stdout.toString()).toContain('stopped')
    expect(await answers(port)).toBe(false)
    expect(existsSync(noteOf(port, 'cfg-stop'))).toBe(false)
  })

  test('with a connector for another address (--app) on the port, it says so, and gh sprawniej stop stops that one too', async () => {
    const port = freePort()
    const dev = running(['--no-open', '--port', port, '--app', 'http://localhost:5173/'], 'cfg-app')
    try {
      const out = await readUntil(dev, /#\/connect\//)
      expect(out).toContain('for http://localhost:5173/')
      expect(out).toContain(`http://localhost:5173/#/connect/${port}/`)
      dev.kill()
      await dev.exited
      const other = running(['--no-open', '--port', port], 'cfg-app')
      const said = await new Response(other.stderr).text()
      expect(await other.exited).toBe(1)
      expect(said).toContain('another address')
      // with --app, only a connector for that address
      const wrong = stopAt(port, 'cfg-app', ['--app', 'http://localhost:4000/'])
      expect(wrong.stdout.toString()).toContain('another address')
      expect(await fetch(`http://127.0.0.1:${port}/hello`, { method: 'POST' }).then(() => true, () => false)).toBe(true)
      const right = stopAt(port, 'cfg-app', ['--app', 'http://localhost:5173/'])
      expect(right.stdout.toString()).toContain('for http://localhost:5173/ is stopped')
      expect(await fetch(`http://127.0.0.1:${port}/hello`, { method: 'POST' }).then(() => true, () => false)).toBe(false)
      // without it, any connector on the port
      const again = running(['--no-open', '--port', port, '--app', 'http://localhost:5173/'], 'cfg-app')
      await readUntil(again, /#\/connect\//)
      again.kill()
      await again.exited
      const stopped = stopAt(port, 'cfg-app')
      expect(stopped.stdout.toString()).toContain('stopped')
      expect(await fetch(`http://127.0.0.1:${port}/hello`, { method: 'POST' }).then(() => true, () => false)).toBe(false)
    } finally {
      dev.kill()
      stopAt(port, 'cfg-app')
    }
  })

  test('gh sprawniej stop with nothing running says so', () => {
    const stopped = stopAt(freePort(), 'cfg-none')
    expect(stopped.exitCode).toBe(0)
    expect(stopped.stdout.toString()).toContain('isn’t running')
  })

  test('gh sprawniej stop never ends another program that got the noted number', async () => {
    const port = freePort()
    const other = Bun.spawn(['/bin/sleep', '30'])
    try {
      mkdirSync(join(root, 'cfg-other', 'sprawniej-connector'), { recursive: true, mode: 0o700 })
      writeFileSync(noteOf(port, 'cfg-other'), JSON.stringify({ pid: other.pid, port: Number(port) }), { mode: 0o600 })
      stopAt(port, 'cfg-other')
      await Bun.sleep(300)
      expect(other.exitCode).toBeNull()
      expect(other.killed).toBe(false)
    } finally {
      other.kill()
    }
  })

  test('a second connector on the same port is told the port is taken', () => {
    const first = Bun.serve({ hostname: '127.0.0.1', port: 0, reusePort: true, fetch: () => new Response('first') })
    const run = start(['--port', String(first.port)], { GH_PATH: gh })
    void first.stop(true)
    expect(run.stderr.toString()).toContain('is taken')
    expect(run.exitCode).toBe(1)
  })

  test('the help no longer offers --no-open, as the link is never opened, but --no-open is still accepted', () => {
    const help = start(['--help'])
    expect(help.exitCode).toBe(0)
    expect(help.stdout.toString()).toContain('--port')
    expect(help.stdout.toString()).not.toContain('open')
    // the start helper passes --no-open: an unknown option would end it before gh is even asked
    expect(start([]).stderr.toString()).not.toMatch(/unknown|unexpected/i)
  })

  test('says so when the GitHub CLI isn’t installed, apart from when it is signed out', () => {
    // a PATH with no gh on it (computers that build this, like GitHub's runners, often have one in /usr/bin)
    const nothing = join(root, 'no-programs')
    mkdirSync(nothing, { recursive: true })
    const missing = start([], { PATH: nothing })
    expect(missing.stderr.toString()).toContain('isn’t installed')
    expect(missing.stderr.toString()).toContain('https://cli.github.com')
    const out = join(root, 'gh-out')
    writeFileSync(out, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const signedOut = start([], { GH_PATH: out })
    expect(signedOut.stderr.toString()).toContain('gh auth login')
    expect(signedOut.stderr.toString()).not.toContain('isn’t installed')
  })

  test('a relative XDG_CONFIG_HOME is ignored, as the standard says', () => {
    const home = mkdtempSync(join(tmpdir(), 'sprawniej-xdg-'))
    for (const d of ['cfg', '.config']) {
      mkdirSync(join(home, d, 'sprawniej-connector'), { recursive: true, mode: 0o700 })
      writeFileSync(join(home, d, 'sprawniej-connector', 'browsers.json'), '{"browsers":[]}', { mode: 0o600 })
    }
    Bun.spawnSync([process.execPath, MAIN, 'forget'], { cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: 'cfg' } })
    expect(existsSync(join(home, '.config', 'sprawniej-connector', 'browsers.json'))).toBe(false)
    expect(existsSync(join(home, 'cfg', 'sprawniej-connector', 'browsers.json'))).toBe(true)
  })
})

describe('talking to GitHub', () => {
  test('the key goes only over checked TLS, even when the environment says not to check', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprawniej-tls-'))
    const made = Bun.spawnSync(['/usr/bin/openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem')], { stderr: 'ignore' })
    expect(made.exitCode).toBe(0)
    const script = join(root, 'run.ts')
    const dir = resolve(import.meta.dir, '..')
    writeFileSync(
      script,
      `import { connector } from ${JSON.stringify(join(dir, 'server.ts'))}
import { Pairings } from ${JSON.stringify(join(dir, 'pairings.ts'))}
import { CONNECTOR_HEADER, keyId, PROTOCOL, PROTOCOL_HEADER, SEALED_PATH, sealRequest } from ${JSON.stringify(join(dir, 'protocol.ts'))}
let heard = 0
const fake = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { key: Bun.file(${JSON.stringify(join(root, 'key.pem'))}), cert: Bun.file(${JSON.stringify(join(root, 'cert.pem'))}) }, fetch: () => (heard++, Response.json({ login: 'ana' })) })
let state = { browsers: [] }
const pairings = new Pairings({ load: () => state, save: (s) => (state = s) })
const APP = 'https://app.example'
const handle = connector({ port: 1, origins: [APP], pairings, gh: { login: async () => 'ana', token: async () => 'gho_ana' }, upstream: 'https://127.0.0.1:' + fake.port })
const secret = pairings.add('ana', APP)
const hi = await handle(new Request('http://127.0.0.1:1/hello', { method: 'POST', headers: { Origin: APP, Host: '127.0.0.1:1', [CONNECTOR_HEADER]: (await keyId(secret)) + '.hello1', [PROTOCOL_HEADER]: String(PROTOCOL) } }))
console.log('hello=' + hi.status)
const { boot } = await hi.json()
const sealed = await sealRequest(secret, boot, { method: 'GET', path: '/github/user' })
const res = await handle(new Request('http://127.0.0.1:1' + SEALED_PATH, { method: 'POST', headers: { Origin: APP, Host: '127.0.0.1:1', [CONNECTOR_HEADER]: sealed.header, 'Content-Length': String(sealed.body.length) }, body: sealed.body }))
console.log('sealed=' + res.status + ' heard=' + heard)
// the same fake, trusted: it is reached, so the test above shows something
console.log('control=' + (await fetch('https://127.0.0.1:' + fake.port, { tls: { rejectUnauthorized: false } }).then((r) => r.status, () => 'no')))
fake.stop(true)
`,
    )
    const run = Bun.spawnSync([process.execPath, script], { env: { PATH: '/usr/bin:/bin', HOME: root, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, timeout: 20_000 })
    const out = run.stdout.toString()
    expect(out).toContain('hello=200')
    expect(out).toContain('sealed=200 heard=0')
    expect(out).toContain('control=200')
  })
})

describe('the release build', () => {
  test('names each file the way gh looks for it', () => {
    const build = readFileSync(BUILD, 'utf8')
    for (const name of ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64', 'windows-amd64']) expect(build).toContain(name)
    expect(build).not.toMatch(/gh-sprawniej-\$target\b/)
  })

  test('is made with one known version of Bun, and runs on older x64 processors too', () => {
    const build = readFileSync(BUILD, 'utf8')
    expect(build).toMatch(/BUN_VERSION=\d+\.\d+\.\d+/)
    expect(build).toContain('bun --version')
    expect(build).toContain('linux-amd64:linux-x64-baseline')
    expect(build).toContain('windows-amd64:windows-x64-baseline')
  })
})

describe('the port', () => {
  test('nothing started later can share it, not even with SO_REUSEPORT', async () => {
    const { listen } = await import('../listen.ts')
    const mine = listen(0, () => new Response('connector'))
    expect(() => Bun.serve({ hostname: '127.0.0.1', port: mine.port, reusePort: true, fetch: () => new Response('impostor') })).toThrow()
    for (let i = 0; i < 5; i++) expect(await (await fetch(`http://127.0.0.1:${mine.port}/`)).text()).toBe('connector')
    void mine.stop(true)
  })
})

describe('asking gh', () => {
  let log: string
  let gh: typeof import('../gh.ts').ghCli
  let remember: number
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sprawniej-gh-'))
    log = join(dir, 'calls')
    const fake = join(dir, 'gh')
    // signed in as ana until the file "out" exists; logs its arguments and whether a key came from the environment
    writeFileSync(
      fake,
      `#!/bin/sh\necho "$* env=\${GH_TOKEN:-none}" >> ${JSON.stringify(log)}\n[ -e ${JSON.stringify(join(dir, 'out'))} ] && exit 1\ncase "$1" in api) echo ana ;; auth) echo gho_$(date +%s%N) ;; esac\n`,
    )
    chmodSync(fake, 0o755)
    process.env.GH_PATH = fake
    process.env.GH_TOKEN = 'from-environment'
    const m = await import('../gh.ts')
    gh = m.ghCli
    remember = m.REMEMBER
  })
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])

  test('asks for the pinned account’s key on github.com, never with a key from the environment', async () => {
    const g = gh()
    expect(await g.login()).toBe('ana')
    await g.token('ana')
    const [, auth] = calls().slice(-2)
    expect(auth).toBe('auth token --hostname github.com --user ana env=none')
    expect(calls().every((c) => c.endsWith('env=none'))).toBe(true)
  })

  test('remembers a key for a minute at most, and asks again when told to', async () => {
    const g = gh()
    const before = calls().length
    expect(remember).toBeLessThanOrEqual(60_000)
    const a = await g.token('ana')
    expect(await g.token('ana')).toBe(a)
    expect(calls().length).toBe(before + 1)
    await g.token('ana', true)
    expect(calls().length).toBe(before + 2)
  })
})

describe('how it looks', () => {
  const ESC = '\x1b['
  const run = (args: string[], env: Record<string, string> = {}) => {
    const cfg = mkdtempSync(join(tmpdir(), 'sprawniej-look-'))
    return Bun.spawnSync([process.execPath, MAIN, ...args], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, XDG_CONFIG_HOME: cfg, ...env }, stdin: 'ignore' })
  }

  test('no colour codes when the output goes to another program', () => {
    for (const args of [['--help'], ['forget'], ['--port', '1']]) {
      const r = run(args)
      expect(r.stdout.toString() + r.stderr.toString()).not.toContain(ESC)
    }
  })
  test('FORCE_COLOR gives colour, with the same words', () => {
    const r = run(['forget'], { FORCE_COLOR: '1' })
    expect(r.stdout.toString()).toContain(ESC)
    expect(visible(r.stdout.toString())).toContain('Every browser is disconnected.')
  })
  test('the help is in colour too', () => {
    const r = run(['--help'], { FORCE_COLOR: '1' })
    expect(r.stdout.toString()).toContain(ESC)
    expect(visible(r.stdout.toString())).toContain('gh sprawniej forget')
  })
  test('an error is marked in colour on its own stream', () => {
    const r = run(['--port', '1'], { FORCE_COLOR: '1' })
    expect(r.exitCode).toBe(1)
    expect(r.stderr.toString()).toContain(ESC)
    expect(visible(r.stderr.toString())).toContain('✖ The port is a number')
  })
  test('NO_COLOR wins', () => {
    const r = run(['forget'], { FORCE_COLOR: '1', NO_COLOR: '1' })
    expect(r.stdout.toString()).not.toContain(ESC)
  })
})
