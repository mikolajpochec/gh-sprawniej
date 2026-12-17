/**
 * `gh sprawniej`: connects a browser to the connector, starting the connector first when it doesn't run yet.
 * `gh sprawniej serve` is the connector alone, as it starts at login (service.ts); it never shows a link.
 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { findProgram } from './find.ts'
import { linkAtStart, stopCommand } from './flow.ts'
import { GhMissing, ghCli } from './gh.ts'
import { listen } from './listen.ts'
import { openLink, tidyOpened } from './open.ts'
import { Pairings } from './pairings.ts'
import { CONNECTOR_HEADER, DEFAULT_PORT as PORT, showShortCode } from './protocol.ts'
import { connector } from './server.ts'
import { plan, serviceProgram } from './service.ts'
import { setup, type Settings } from './setup.ts'
import { fileStore } from './store.ts'
import { answered, colorOn, colors, detail, note, question, rows } from './style.ts'

const APP = 'https://mikolajpochec.github.io/sprawniej/'

// gh starts an extension in whatever folder you are in, maybe a repository someone else made: nothing is looked up there
process.chdir(homedir())

const out = colors(colorOn(process.stdout, process.env))
const err = colors(colorOn(process.stderr, process.env))

const help = (c = out) => `${c.bold('Sprawniej connector')} ${c.dim('· use Sprawniej with the GitHub CLI’s sign-in, without a GitHub key in the browser')}

  ${c.cyan('gh sprawniej')}           connect a browser (starting the connector in the background first if it doesn't run)
  ${c.cyan('gh sprawniej stop')}      stop the connector running in the background
  ${c.cyan('gh sprawniej setup')}     choose whether it starts by itself when you log in, and more
  ${c.cyan('gh sprawniej forget')}    disconnect every browser

  ${c.cyan('--app')} <address>        another address of Sprawniej ${c.dim(`(default ${APP})`)}
  ${c.cyan('--port')} <number>        another port, for Sprawniej's development server only ${c.dim(`(default ${PORT})`)}
  ${c.cyan('--no-open')}              only show the link, don't open the browser

${c.dim('To remove it, run “gh sprawniej setup”, answer no to starting by itself, run “gh sprawniej stop”, then “gh extension remove sprawniej”.')}
`

function fail(message: string): never {
  console.error(note(err, 'error', message))
  process.exit(1)
}

/** the plain help, after an error */
function failHelp(message?: string): never {
  console.error(`${message ? `${note(err, 'error', message)}\n\n` : ''}${help(err)}`)
  process.exit(1)
}

function options() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: { app: { type: 'string', default: APP }, port: { type: 'string', default: String(PORT) }, open: { type: 'boolean', default: true }, help: { type: 'boolean', short: 'h' } },
      allowNegative: true,
    })
  } catch (e) {
    return failHelp((e as Error).message)
  }
}

const { values, positionals } = options()
if (values.help) {
  console.log(help())
  process.exit(0)
}
const command = positionals[0]
if (positionals.length > 1 || (command !== undefined && !['forget', 'setup', 'serve', 'stop'].includes(command))) failHelp()

// a relative one is to be ignored (XDG Base Directory spec), and it would point into whatever folder this was
const xdg = process.env.XDG_CONFIG_HOME
const configHome = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config')
const dir = join(configHome, 'sprawniej-connector')
const store = fileStore(dir)
const unsafe = store.problem()
if (unsafe) fail(unsafe)

const port = Number(values.port)
if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('The port is a number from 1024 to 65535.')
if (!URL.canParse(values.app) || !/^https?:$/.test(new URL(values.app).protocol)) fail('--app is the address of Sprawniej, like https://example.com/sprawniej/')
const app = new URL(values.app)
/** what it was started with differs from the published app's: a development run */
const development = app.href !== APP || port !== PORT
// over plain http anyone on the way could change the page, and it would hold your connection
if (app.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(app.hostname)) fail('--app over http works only for this computer (localhost). Use an https address.')

if (command === 'forget') {
  store.clear()
  console.log(note(out, 'ok', 'Every browser is disconnected.'))
  process.exit(0)
}

// ---------- settings and starting at login ----------

const settingsFile = join(dir, 'settings.json')
function readSettings(): Partial<Settings> | null {
  try {
    const s = JSON.parse(readFileSync(settingsFile, 'utf8')) as Partial<Settings> | null
    return s && typeof s === 'object' ? s : {}
  } catch {
    return null
  }
}
/** written whole and moved in place */
function writePrivate(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameSync(temp, file)
}

/** one of the computer's own programs, by its full name */
function runProgram(cmd: string[]): number {
  const program = isAbsolute(cmd[0]) ? cmd[0] : findProgram(cmd[0])
  if (!program) return 127
  return Bun.spawnSync([program, ...cmd.slice(1)], { stdout: 'ignore', stderr: 'ignore' }).exitCode ?? 1
}

/** how the connector is started (at login or in the background), with the address and port of this run */
// the address as it was read, so nothing odd in how it was typed ends up in the service
const serveArgs = () => ['serve', ...(app.href !== APP ? ['--app', new URL(values.app).href] : []), ...(port !== PORT ? ['--port', String(port)] : [])]
/** a release is one program; from the source, Bun runs this file */
const compiled = Bun.main.startsWith('/$bunfs/') || /~BUN/.test(Bun.main)

/** how this computer would start the connector at login, with what it was started with now */
function loginPlan() {
  const ghPath = process.env.GH_PATH && isAbsolute(process.env.GH_PATH) ? process.env.GH_PATH : findProgram('gh')
  const args = serveArgs()
  const env: Record<string, string> = { HOME: homedir(), PATH: [...new Set([...(ghPath ? [dirname(ghPath)] : []), '/usr/bin', '/bin'])].join(':') }
  if (ghPath) env.GH_PATH = ghPath
  if (xdg && isAbsolute(xdg)) env.XDG_CONFIG_HOME = xdg
  const spec = { program: serviceProgram({ execPath: process.execPath, main: Bun.main, compiled, args }), env, home: homedir(), log: join(homedir(), 'Library', 'Logs', 'sprawniej-connector.log') }
  return plan(process.platform, spec, { uid: process.getuid?.() ?? 0, configHome })
}

async function runSetup(): Promise<Settings> {
  const p = loginPlan()
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  // Ctrl+C while it asks: stop, with nothing changed
  rl.on('SIGINT', () => {
    console.log('')
    process.exit(130)
  })
  console.log(`\n${out.bold('Sprawniej connector')} ${out.dim('· setup')}`)
  try {
    return await setup(p, readSettings() ?? {}, {
      ask: async (q, yes, hint) => {
        const asked = question(out, q, yes, hint)
        const typed = await rl.question(asked)
        const value = typed.trim() === '' ? yes : /^y/i.test(typed.trim())
        // in a terminal, the question and what was typed become one line with the answer
        if (out.on && process.stdout.isTTY) process.stdout.write(`\x1b[${rows(asked + typed, process.stdout.columns ?? 0)}A\r\x1b[J`)
        console.log(answered(out, q, value))
        return value
      },
      // what came of an answer hangs under it; the rest is plain
      say: (l, kind) => console.log(kind === 'ok' || kind === 'warn' ? detail(out, kind, l) : kind ? note(out, kind, l) : out.dim(l)),
      installed: () => !!p && existsSync(p.file),
      write: (f, c) => writePrivate(f, c),
      remove: (f) => rmSync(f, { force: true }),
      run: runProgram,
      saveSettings: (s) => writePrivate(settingsFile, JSON.stringify(s, null, 2)),
    }, development ? { app: port !== PORT ? `${app.href} on port ${port}` : app.href } : {})
  } finally {
    rl.close()
  }
}

if (command === 'setup') {
  if (!process.stdin.isTTY) fail('Run “gh sprawniej setup” in a terminal. It asks a few questions.')
  await runSetup()
  console.log(`\n${out.dim('Run')} ${out.cyan('gh sprawniej')} ${out.dim('to connect a browser.')}`)
  process.exit(0)
}

// ---------- the connector ----------

/** which connector runs on this port (its process), noted by the connector itself */
const runningFile = join(dir, `running-${port}.json`)
function notedPid(): number | undefined {
  try {
    const r = JSON.parse(readFileSync(runningFile, 'utf8')) as { pid?: unknown }
    return typeof r.pid === 'number' ? r.pid : undefined
  } catch {
    return undefined
  }
}

/**
 * Who answers on the port: a connector for this run's address, one for another address (--app), or nothing of ours.
 * Asked, never read from the note, which one that ended badly may leave.
 */
async function onPort(): Promise<'ours' | 'other' | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/hello`, { method: 'POST', headers: { Origin: app.origin }, signal: AbortSignal.timeout(1000) })
    if (res.headers.has(CONNECTOR_HEADER)) return 'ours'
    return res.status === 403 && (await res.text()).startsWith('Only the Sprawniej page') ? 'other' : null
  } catch {
    return null
  }
}
const answering = async () => (await onPort()) === 'ours'

/** the noted process is a connector serving, never another program that got its number since */
function isConnector(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform === 'win32') return true
  const ps = Bun.spawnSync(['/bin/ps', '-p', String(pid), '-o', 'command='], { stderr: 'ignore' })
  const line = ps.stdout.toString()
  return /sprawniej/.test(line) && /\bserve\b/.test(line)
}

if (command === 'stop') {
  const pid = notedPid()
  const there = await onPort()
  if (pid === undefined || !there || !isConnector(pid)) {
    console.log(note(out, 'info', 'Sprawniej connector isn’t running.'))
    process.exit(0)
  }
  // asked for one address: a connector for another one is left running
  if (app.href !== APP && there !== 'ours') {
    console.log(note(out, 'info', `The connector on port ${port} is for another address of Sprawniej, so it keeps running. Run “${stopCommand({ app: APP, port, defaultApp: APP, defaultPort: PORT })}” to stop it.`))
    process.exit(0)
  }
  // it ends cleanly, so what started it at login doesn't start it again before the next login
  process.kill(pid, 'SIGTERM')
  for (let i = 0; i < 60 && (await onPort()); i++) await Bun.sleep(50)
  const atLogin = readSettings()?.atLogin
  console.log(note(out, 'ok', `Sprawniej connector${app.href !== APP && there === 'ours' ? ` for ${app.href}` : ''} is stopped.${atLogin ? ` ${out.dim('It starts again when you log in.')}` : ''}`))
  process.exit(0)
}

const gh = ghCli()
const pairings = new Pairings(store)

/** start the connector here; false when the port is taken */
function serve(onPair: (login: string) => void): boolean {
  const handler = connector({ port, origins: [app.origin], pairings, gh, onPair })
  try {
    listen(port, handler)
  } catch (e) {
    if ((e as { code?: string }).code === 'EADDRINUSE') return false
    fail(String(e))
  }
  // only now: one that didn't get the port leaves the links of the one that has it
  handler.started()
  writePrivate(runningFile, JSON.stringify({ pid: process.pid, port }))
  process.on('exit', () => {
    try {
      if ((JSON.parse(readFileSync(runningFile, 'utf8')) as { pid?: number }).pid === process.pid) rmSync(runningFile, { force: true })
    } catch {
      /* gone already */
    }
  })
  return true
}
// the page opened on Linux goes with the connector
process.on('exit', tidyOpened)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(0))

if (command === 'serve') {
  // as it starts at login: no questions, no links; what it says goes to a log
  if (!serve((who) => console.log(`${new Date().toISOString()} A browser connected as @${who}.`))) fail(`Port ${port} is taken. The connector didn’t start.`)
  console.log(`${new Date().toISOString()} Sprawniej connector is running on port ${port}.`)
} else {
  const canAsk = !!process.stdin.isTTY
  let settings = readSettings()
  // the first time in a terminal: the few questions (a development run says the address starting at login would use)
  if (canAsk && settings === null) settings = await runSetup()
  const open = values.open && settings?.open !== false

  const login = await gh
    .login()
    .catch((e: unknown) =>
      fail(e instanceof GhMissing ? 'The GitHub CLI isn’t installed. Get it from https://cli.github.com, then run: gh auth login' : 'The GitHub CLI isn’t signed in, or GitHub can’t be reached. Run: gh auth login'),
    )

  /** a link for the connector running here; the code goes in the file it reads */
  const connectBrowser = (): string => {
    const { code, short } = pairings.newCodes(login)
    // on a copy: the address itself stays as it was given (the stop hint repeats it)
    const link = new URL(app)
    link.hash = `#/connect/${port}/${code}`
    // the app looks for a typed code only on the connector's own port
    const typed = port === PORT ? `\n  ${out.dim('or type')}  ${out.bold(out.cyan(showShortCode(short)))}  ${out.dim('where Sprawniej asks for a code')}` : ''
    console.log(`\n  Connect a browser as ${out.bold(`@${login}`)}. ${out.dim('It works once, for 10 minutes.')}\n\n  ${out.dim('open   ')}  ${out.cyan(link.href)}${typed}\n`)
    if (open) openLink(link.href)
    return code
  }

  /** the connector runs (at login, or in the background): connect a browser to it, then end */
  const linkFor = async (): Promise<void> => {
    // run by a script, with a browser connected already: nothing to do
    if (!linkAtStart({ terminal: canAsk, paired: pairings.count > 0 })) return
    let code: string | undefined = connectBrowser()
    if (canAsk) {
      console.log(out.dim('Waiting for the browser. Press Enter for a new link, or Ctrl+C to close this.'))
      // only when this closes: the connector itself goes on
      process.on('exit', () => console.log(`\n${out.dim('The connector goes on in the background. To stop it, run')} ${out.cyan(stopCommand({ app: app.href, port, defaultApp: APP, defaultPort: PORT }))}${out.dim('.')}`))
      process.stdin.on('data', () => {
        if (code) pairings.dropCode(code)
        code = connectBrowser()
      })
    }
    // the link stops working when this ends
    process.on('exit', () => code && pairings.dropCode(code))
    for (;;) {
      await Bun.sleep(500)
      if (!code) continue
      const state = pairings.codeState(code)
      if (state === 'used') {
        console.log(note(out, 'ok', `A browser connected as ${out.bold(`@${login}`)}.`))
        code = undefined
        process.exit(0)
      }
      if (state === 'gone') {
        code = undefined
        if (!canAsk) fail('The link stopped working (too old, or a newer one was made). Run “gh sprawniej” again.')
        console.log(note(out, 'warn', 'That link stopped working (too old, or a newer one was made). Press Enter for a new one.'))
      }
    }
  }

  /** start the connector on its own, so it goes on after this terminal closes; its words go to a log */
  const startInBackground = async (): Promise<void> => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const log = openSync(join(dir, 'connector.log'), 'a', 0o600)
    const [program, ...args] = serviceProgram({ execPath: process.execPath, main: Bun.main, compiled, args: serveArgs() })
    const child = spawn(program, args, { detached: true, stdio: ['ignore', log, log], env: process.env, cwd: homedir() })
    closeSync(log)
    let ended: number | null | undefined
    child.on('exit', (code) => (ended = code ?? 1))
    for (let i = 0; i < 200 && ended === undefined; i++) {
      await Bun.sleep(50)
      if (ended === undefined && (await answering())) {
        child.unref()
        return
      }
    }
    if (ended === undefined) child.kill()
    fail(ended === undefined ? `The connector didn’t start. See ${join(dir, 'connector.log')}.` : `Port ${port} is taken, maybe by another program. Close it, then run “gh sprawniej” again.`)
  }

  // started at login just now: give it a moment
  for (let i = 0; i < 50 && settings?.atLogin && !(await answering()); i++) await Bun.sleep(100)

  const there = await onPort()
  if (there === 'other')
    fail(`A connector for another address of Sprawniej runs on port ${port}. Stop it with “${stopCommand({ app: APP, port, defaultApp: APP, defaultPort: PORT })}”, then run this again.`)
  const shown = app.href !== APP ? ` for ${out.cyan(app.href)}` : ''
  if (there === 'ours') {
    const where = settings?.atLogin ? 'it starts by itself when you log in' : 'in the background'
    console.log(note(out, 'ok', `Sprawniej connector is running${shown} ${out.dim(`(${where})`)}.`))
  } else {
    await startInBackground()
    console.log(note(out, 'ok', `Sprawniej connector is running${shown} ${out.dim('(in the background)')}.`))
  }
  if (port !== PORT) console.log(note(out, 'info', `The published Sprawniej connects only to port ${PORT}. Use this one with a development build.`))
  await linkFor()
}
