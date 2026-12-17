/** `gh sprawniej`: starts the connector and connects a browser to it. */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { GhMissing, ghCli } from './gh.ts'
import { openLink } from './open.ts'
import { Pairings } from './pairings.ts'
import { DEFAULT_PORT as PORT } from './protocol.ts'
import { connector } from './server.ts'
import { fileStore } from './store.ts'

const APP = 'https://mikolajpochec.github.io/sprawniej/'
/** the biggest request the page sends: one file of a save (src/github/api.ts sends big ones on their own) */
const BIGGEST = 64 * 1024 * 1024

// gh starts an extension in whatever folder you are in, maybe a repository someone else made: nothing is looked up there
process.chdir(homedir())

const HELP = `Sprawniej connector: use Sprawniej with the GitHub CLI's sign-in, without a GitHub key in the browser.

  gh sprawniej           start it (the first time, it opens Sprawniej to connect your browser)
  gh sprawniej forget    disconnect every browser

  --app <address>        another address of Sprawniej (default ${APP})
  --port <number>        another port, for a development build of Sprawniej only (default ${PORT})
  --no-open              only show the link, don't open the browser
`

function fail(message: string): never {
  console.error(message)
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
    return fail(`${(e as Error).message}\n\n${HELP}`)
  }
}

const { values, positionals } = options()
if (values.help) {
  console.log(HELP)
  process.exit(0)
}

// a relative one is to be ignored (XDG Base Directory spec), and it would point into whatever folder this was
const xdg = process.env.XDG_CONFIG_HOME
const store = fileStore(join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'sprawniej-connector'))
const unsafe = store.problem()
if (unsafe) fail(unsafe)

if (positionals.length && positionals[0] !== 'forget') fail(HELP)

const port = Number(values.port)
if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('The port is a number from 1024 to 65535.')
if (!URL.canParse(values.app) || !/^https?:$/.test(new URL(values.app).protocol)) fail('--app is the address of Sprawniej, like https://example.com/sprawniej/')
const app = new URL(values.app)
// over plain http anyone on the way could change the page, and it would hold your connection
if (app.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(app.hostname)) fail('--app over http works only for this computer (localhost). Use an https address.')

if (positionals[0] === 'forget') {
  store.clear()
  console.log('Every browser is disconnected.')
  process.exit(0)
}
const gh = ghCli()
const login = await gh
  .login()
  .catch((e: unknown) =>
    fail(e instanceof GhMissing ? 'The GitHub CLI isn’t installed. Get it from https://cli.github.com, then run: gh auth login' : 'The GitHub CLI isn’t signed in, or GitHub can’t be reached. Run: gh auth login'),
  )

const pairings = new Pairings(store)
const onPair = (who: string) => console.log(`A browser connected as @${who}.`)
try {
  Bun.serve({
    hostname: '127.0.0.1',
    port,
    // never shares the port: a second connector, or anything else on it, means this one doesn't start
    reusePort: false,
    idleTimeout: 120,
    maxRequestBodySize: BIGGEST,
    development: false,
    error: () => new Response('Something went wrong.\n', { status: 500 }),
    fetch: connector({ port, origins: [app.origin], pairings, gh, onPair }),
  })
} catch (e) {
  fail((e as { code?: string }).code === 'EADDRINUSE' ? `Port ${port} is taken, maybe by the connector in another window. Close that one, or the program using the port.` : String(e))
}

const canAsk = !!process.stdin.isTTY

function connectBrowser(open: boolean) {
  app.hash = `#/connect/${port}/${pairings.newCode(login)}`
  console.log(`\nConnect a browser as @${login} with this link. It works once, for 10 minutes.\n${app.href}\n`)
  if (open) openLink(app.href)
}

console.log(`Sprawniej connector is running. Keep this window open, and press Ctrl+C to stop.`)
if (port !== PORT) console.log(`The published Sprawniej connects only to port ${PORT}. Use this one with a development build.`)
if (canAsk) console.log('Press Enter to connect another browser.')
if (!pairings.count) connectBrowser(values.open)
if (canAsk) process.stdin.on('data', () => connectBrowser(values.open))
