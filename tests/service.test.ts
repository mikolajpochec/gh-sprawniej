import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LABEL, launchAgent, plan, serviceProgram, systemdUnit, UNIT, type Plan, type ServiceSpec } from '../service.ts'
import { setup, type Settings, type SetupIO } from '../setup.ts'
import type { Kind } from '../style.ts'

const spec: ServiceSpec = {
  program: ['/Users/ana/.local/share/gh/extensions/gh-sprawniej/gh-sprawniej-darwin-arm64', 'serve', '--app', 'https://x.example/a?b=1&c=<2>'],
  env: { GH_PATH: '/opt/homebrew/bin/gh', PATH: '/opt/homebrew/bin:/usr/bin:/bin', HOME: '/Users/ana' },
  home: '/Users/ana',
  log: '/Users/ana/Library/Logs/sprawniej-connector.log',
}

describe('starting at login on macOS', () => {
  test('a LaunchAgent that runs the connector, starts at login and again if it stops by accident', () => {
    const xml = launchAgent(spec)
    expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-8"?>')
    expect(xml).toContain(`<key>Label</key>\n  <string>${LABEL}</string>`)
    expect(xml).toContain('<key>RunAtLoad</key>\n  <true/>')
    expect(xml).toContain('<key>SuccessfulExit</key>\n    <false/>')
    expect(xml).toContain('<string>serve</string>')
    expect(xml).toContain(`<key>WorkingDirectory</key>\n  <string>/Users/ana</string>`)
    expect(xml).toContain(`<key>StandardOutPath</key>\n  <string>${spec.log}</string>`)
    expect(xml).toContain('<key>GH_PATH</key>\n    <string>/opt/homebrew/bin/gh</string>')
  })

  test('nothing in a value can break out of it', () => {
    const xml = launchAgent(spec)
    expect(xml).toContain('<string>https://x.example/a?b=1&amp;c=&lt;2&gt;</string>')
    expect(xml).not.toContain('<2>')
    const odd = launchAgent({ ...spec, env: { X: `a"b'c</string><key>Y</key><string>z` } })
    expect(odd).toContain('<string>a&quot;b&apos;c&lt;/string&gt;&lt;key&gt;Y&lt;/key&gt;&lt;string&gt;z</string>')
  })

  test('macOS reads it', () => {
    if (process.platform !== 'darwin') return
    const dir = mkdtempSync(join(tmpdir(), 'sprawniej-plist-'))
    const file = join(dir, 'x.plist')
    writeFileSync(file, launchAgent(spec))
    expect(Bun.spawnSync(['/usr/bin/plutil', '-lint', file]).exitCode).toBe(0)
  })

  test('it goes to the person’s LaunchAgents and is started for their login only', () => {
    const p = plan('darwin', spec, { uid: 501, configHome: '/Users/ana/.config' })!
    expect(p.file).toBe(`/Users/ana/Library/LaunchAgents/${LABEL}.plist`)
    expect(p.contents).toBe(launchAgent(spec))
    expect(p.start).toEqual([['/bin/launchctl', 'bootstrap', 'gui/501', p.file]])
    expect(p.stop).toEqual([['/bin/launchctl', 'bootout', `gui/501/${LABEL}`]])
  })
})

describe('starting at login on Linux', () => {
  test('a user service that runs the connector, and again if it stops by accident', () => {
    const unit = systemdUnit({ ...spec, program: ['/home/ana/bin/gh-sprawniej', 'serve'] })
    expect(unit).toContain('[Service]')
    expect(unit).toContain('ExecStart="/home/ana/bin/gh-sprawniej" "serve"')
    expect(unit).toContain('Restart=on-failure')
    expect(unit).toContain('WantedBy=default.target')
    expect(unit).toContain('Environment="GH_PATH=/opt/homebrew/bin/gh"')
    expect(unit).toContain('WorkingDirectory=/Users/ana')
  })

  test('nothing in a value can break out of it, or be read as one of systemd’s own', () => {
    const unit = systemdUnit({ ...spec, program: ['/a b/c', 'x"y\\z', '50%', '$HOME'] })
    expect(unit).toContain('ExecStart="/a b/c" "x\\"y\\\\z" "50%%" "$$HOME"')
    expect(() => systemdUnit({ ...spec, program: ['/a', 'b\nExecStartPre=/bin/evil'] })).toThrow()
    expect(() => systemdUnit({ ...spec, env: { X: 'a\nb' } })).toThrow()
  })

  test('a value in its environment keeps a $ as it is (systemd reads no $ there), and doubles only %', () => {
    const unit = systemdUnit({ ...spec, env: { HOME: '/home/jo$e 50%' } })
    expect(unit).toContain('Environment="HOME=/home/jo$e 50%%"')
  })

  test('it goes to the person’s own services and is turned on for them', () => {
    const p = plan('linux', spec, { uid: 1000, configHome: '/home/ana/.config' })!
    expect(p.file).toBe(`/home/ana/.config/systemd/user/${UNIT}`)
    expect(p.start).toEqual([
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', UNIT],
    ])
    expect(p.stop).toEqual([['systemctl', '--user', 'disable', '--now', UNIT]])
    // once the file is gone, systemd forgets it too
    expect(p.tidy).toEqual([['systemctl', '--user', 'daemon-reload']])
  })

  test('not offered on Windows yet', () => {
    expect(plan('win32', spec, { uid: 0, configHome: 'C:\\x' })).toBeNull()
  })
})

describe('what the service runs', () => {
  test('the program from a release runs itself', () => {
    expect(serviceProgram({ execPath: '/x/gh-sprawniej-darwin-arm64', main: '/$bunfs/root/main.ts', compiled: true, args: ['serve'] })).toEqual(['/x/gh-sprawniej-darwin-arm64', 'serve'])
  })
  test('from the source, Bun runs the script with nothing read from around it', () => {
    expect(serviceProgram({ execPath: '/opt/bun/bin/bun', main: '/x/main.ts', compiled: false, args: ['serve', '--port', '5000'] })).toEqual([
      '/opt/bun/bin/bun',
      '--no-install',
      '--no-env-file',
      '--config=/dev/null',
      '/x/main.ts',
      'serve',
      '--port',
      '5000',
    ])
  })
})

/** a computer where questions get these answers ('' = Enter) */
function computer(answers: string[], o: { installed?: boolean; fail?: boolean; locked?: boolean } = {}) {
  const files = new Map<string, string>()
  const ran: string[][] = []
  const said: string[] = []
  const kinds: (Kind | undefined)[] = []
  const asked: string[] = []
  const hints: (string | undefined)[] = []
  let saved: Settings | undefined
  let installed = !!o.installed
  const io: SetupIO = {
    ask: async (q, yes, hint) => {
      asked.push(q)
      hints.push(hint)
      const a = answers.shift() ?? ''
      return a === '' ? yes : /^y/i.test(a)
    },
    say: (l, kind) => {
      said.push(l)
      kinds.push(kind)
    },
    installed: () => installed,
    write: (f, c) => {
      if (o.locked) throw Object.assign(new Error(`EACCES: permission denied, open '${f}'`), { code: 'EACCES' })
      files.set(f, c)
      installed = true
    },
    remove: (f) => {
      files.delete(f)
      installed = false
    },
    run: (cmd) => {
      ran.push(cmd)
      return o.fail && (cmd.includes('bootstrap') || cmd.includes('enable')) ? 1 : 0
    },
    saveSettings: (s) => (saved = s),
  }
  return { io, files, ran, said, kinds, asked, hints, saved: () => saved }
}
const p: Plan = plan('darwin', spec, { uid: 501, configHome: '/Users/ana/.config' })!

describe('the setup questions', () => {
  test('the first time, Enter everywhere: starts at login, opens the browser by itself', async () => {
    const c = computer(['', ''])
    const s = await setup(p, {}, c.io)
    expect(s).toEqual({ atLogin: true, open: true })
    expect(c.saved()).toEqual(s)
    expect(c.files.get(p.file)).toBe(p.contents)
    // stopped first in case an older one runs, then started
    expect(c.ran).toEqual([...p.stop, ...p.start])
    expect(c.asked).toHaveLength(2)
    expect(c.said.join('\n')).toContain('gh sprawniej setup')
  })

  test('no to starting at login takes it away again', async () => {
    const c = computer(['n', 'y'], { installed: true })
    c.files.set(p.file, p.contents)
    const s = await setup(p, { atLogin: true, open: true }, c.io)
    expect(s.atLogin).toBe(false)
    expect(c.files.has(p.file)).toBe(false)
    expect(c.ran).toEqual([...p.stop, ...p.tidy])
  })

  test('no, when it was never on, touches nothing', async () => {
    const c = computer(['n', 'n'])
    expect(await setup(p, {}, c.io)).toEqual({ atLogin: false, open: false })
    expect(c.ran).toEqual([])
    expect(c.files.size).toBe(0)
  })

  test('the answers before are the defaults', async () => {
    const c = computer(['', ''], { installed: false })
    expect(await setup(p, { atLogin: false, open: false }, c.io)).toEqual({ atLogin: false, open: false })
  })

  test('if the computer won’t start it, it says so and leaves nothing behind', async () => {
    const c = computer(['', ''], { fail: true })
    const s = await setup(p, {}, c.io)
    expect(s.atLogin).toBe(false)
    expect(c.files.has(p.file)).toBe(false)
    expect(c.said.join('\n')).toMatch(/couldn’t/)
  })

  test('on Linux, a service that won’t start is turned off and forgotten again, not only its file removed', async () => {
    const linux = plan('linux', spec, { uid: 1000, configHome: '/home/ana/.config' })!
    const c = computer(['', ''], { fail: true })
    expect((await setup(linux, {}, c.io)).atLogin).toBe(false)
    expect(c.files.has(linux.file)).toBe(false)
    expect(c.ran.slice(-2)).toEqual([...linux.stop, ...linux.tidy])
  })

  test('a folder it can’t write to (as on some managed computers) is said, and the answers are still kept', async () => {
    const c = computer(['', ''], { locked: true })
    const s = await setup(p, {}, c.io)
    expect(s).toEqual({ atLogin: false, open: true })
    expect(c.saved()).toEqual(s)
    expect(c.said.join('\n')).toMatch(/couldn’t/)
  })

  test('where starting at login isn’t offered, only the other question is asked', async () => {
    const c = computer([''])
    expect(await setup(null, {}, c.io)).toEqual({ atLogin: false, open: true })
    expect(c.asked).toHaveLength(1)
    expect(c.said.join('\n')).toContain('isn’t offered')
  })
})

describe('how the setup reads', () => {
  test('each question fits on one row of a narrow terminal, with the details as a hint under it', async () => {
    const c = computer(['', ''])
    await setup(p, {}, c.io)
    for (const q of c.asked) expect(`? ${q} (Y/n) `.length).toBeLessThanOrEqual(80)
    expect(c.hints.every((h) => !!h)).toBe(true)
  })
  test('it starts: marked as done', async () => {
    const c = computer(['', ''])
    await setup(p, {}, c.io)
    expect(c.kinds[c.said.findIndex((l) => /runs now/.test(l))]).toBe('ok')
  })
  test('the computer won’t start it: marked as a warning', async () => {
    const c = computer(['', ''], { fail: true })
    await setup(p, {}, c.io)
    expect(c.kinds[c.said.findIndex((l) => /couldn’t/.test(l))]).toBe('warn')
  })
  test('taken away: marked as done', async () => {
    const c = computer(['n', ''], { installed: true })
    await setup(p, { atLogin: true }, c.io)
    expect(c.kinds[c.said.findIndex((l) => /no longer/.test(l))]).toBe('ok')
  })
  test('a run for another address of Sprawniej says which one starting at login will use', async () => {
    const c = computer(['', ''])
    await setup(p, {}, c.io, { app: 'http://localhost:5173/' })
    expect(c.hints[0]).toContain('http://localhost:5173/')
  })
  test('the published one isn’t named', async () => {
    const c = computer(['', ''])
    await setup(p, {}, c.io)
    expect(c.hints[0]).not.toContain('http')
  })
  test('not offered here: marked as information', async () => {
    const c = computer([''])
    await setup(null, {}, c.io)
    expect(c.kinds[c.said.findIndex((l) => /isn’t offered/.test(l))]).toBe('info')
  })
})

test('files only in memory here', () => expect(existsSync('/Users/ana/Library/LaunchAgents')).toBe(false))
