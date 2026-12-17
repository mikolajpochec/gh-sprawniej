/** `gh sprawniej setup`, and the first `gh sprawniej` in a terminal: a few questions, each with a default. */
import type { Plan } from './service.ts'

export interface Settings {
  /** start the connector whenever the person logs in */
  atLogin: boolean
  /** open the browser by itself when a link is made */
  open: boolean
}

export interface SetupIO {
  /** a yes or no question; Enter alone gives `yes` */
  ask: (question: string, yes: boolean) => Promise<boolean>
  say: (line: string) => void
  /** the start-at-login file is there now */
  installed: () => boolean
  write: (file: string, contents: string) => void
  remove: (file: string) => void
  /** run a command; its exit code */
  run: (cmd: string[]) => number
  saveSettings: (s: Settings) => void
}

export async function setup(plan: Plan | null, now: Partial<Settings>, io: SetupIO): Promise<Settings> {
  io.say('Sprawniej connector setup. Press Enter for the answer in capitals. Change it any time with: gh sprawniej setup\n')
  let atLogin = false
  if (!plan) io.say('Starting by itself at login isn’t offered on this system yet. Run “gh sprawniej” when you use Sprawniej.')
  else {
    const want = await io.ask('Start the connector by itself whenever you log in to this computer, so Sprawniej can always save?', now.atLogin ?? true)
    if (want) atLogin = startAtLogin(plan, io)
    else if (io.installed()) {
      takeAway(plan, io)
      io.say('It no longer starts by itself.')
    }
  }
  const open = await io.ask('Open Sprawniej in your browser by itself when a browser needs connecting?', now.open ?? true)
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
  const couldnt = (why: string) => io.say(`The computer couldn’t start it by itself (${why}). Run “gh sprawniej” when you use Sprawniej instead.`)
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
  io.say('It starts by itself whenever you log in, and it runs now.')
  return true
}
