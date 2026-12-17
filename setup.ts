/** `gh sprawniej setup`, and the first `gh sprawniej` in a terminal: a few questions, each with a default. */
import type { Plan } from './service.ts'
import type { Kind } from './style.ts'

export interface Settings {
  /** start the connector whenever the person logs in */
  atLogin: boolean
  /** open the browser by itself when a link is made */
  open: boolean
}

export interface SetupIO {
  /** a yes or no question, short enough for one row, with more under it; Enter alone gives `yes` */
  ask: (question: string, yes: boolean, hint?: string) => Promise<boolean>
  say: (line: string, kind?: Kind) => void
  /** the start-at-login file is there now */
  installed: () => boolean
  write: (file: string, contents: string) => void
  remove: (file: string) => void
  /** run a command; its exit code */
  run: (cmd: string[]) => number
  saveSettings: (s: Settings) => void
}

/** `app`: started for another address of Sprawniej (a development run), which starting at login then uses too */
export async function setup(plan: Plan | null, now: Partial<Settings>, io: SetupIO, o: { app?: string } = {}): Promise<Settings> {
  io.say('Enter picks the answer in capitals. Change them any time with “gh sprawniej setup”.\n')
  let atLogin = false
  if (!plan) io.say('Starting by itself at login isn’t offered on this system yet. Run “gh sprawniej” when you use Sprawniej.', 'info')
  else {
    const hint = o.app ? `It will connect to ${o.app}, as this run does.` : 'Otherwise run “gh sprawniej” again after you restart your computer.'
    const want = await io.ask('Start the connector when you log in?', now.atLogin ?? true, hint)
    if (want) atLogin = startAtLogin(plan, io)
    else if (io.installed()) {
      takeAway(plan, io)
      io.say('It no longer starts by itself.', 'ok')
    }
  }
  const open = await io.ask('Open the browser by itself for new links?', now.open ?? true, 'Otherwise copy the link it shows into your browser.')
  const settings = { atLogin, open }
  io.saveSettings(settings)
  return settings
}

/** stopped, its file removed, and forgotten by the computer */
function takeAway(plan: Plan, io: SetupIO) {
  for (const cmd of plan.stop) io.run(cmd)
  io.remove(plan.file)
  for (const cmd of plan.tidy) io.run(cmd)
}

/** written and started now; false (and nothing left behind) when the computer won't */
function startAtLogin(plan: Plan, io: SetupIO): boolean {
  const couldnt = (why: string) => io.say(`The computer couldn’t start it by itself (${why}). Run “gh sprawniej” when you use Sprawniej instead.`, 'warn')
  // an older one may run: it stops first, and failing to stop what doesn't run is fine
  for (const cmd of plan.stop) io.run(cmd)
  try {
    io.write(plan.file, plan.contents)
  } catch (e) {
    couldnt((e as Error).message)
    return false
  }
  for (const cmd of plan.start) {
    if (io.run(cmd) !== 0) {
      takeAway(plan, io)
      couldnt(cmd.join(' '))
      return false
    }
  }
  io.say('It starts by itself whenever you log in, and it runs now.', 'ok')
  return true
}
