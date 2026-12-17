/**
 * Starting the connector whenever the person logs in: a LaunchAgent on macOS, a systemd user service on Linux.
 * Everything here is made from plain values, so it can be checked without touching the computer.
 */

export const LABEL = 'io.github.mikolajpochec.sprawniej-connector'
export const UNIT = 'sprawniej-connector.service'

export interface ServiceSpec {
  /** the program and its arguments, each in full */
  program: string[]
  /** what it finds in its environment: never a GitHub key */
  env: Record<string, string>
  /** its folder */
  home: string
  /** where it writes what it says (macOS) */
  log: string
}

export interface Plan {
  /** the file that makes it start at login */
  file: string
  contents: string
  /** run after writing it, to start it now */
  start: string[][]
  /** run before removing it, to stop it */
  stop: string[][]
  /** run after removing it, so the computer forgets it too */
  tidy: string[][]
}

const xml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

export function launchAgent(s: ServiceSpec): string {
  const str = (v: string) => `<string>${xml(v)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(LABEL)}
  <key>ProgramArguments</key>
  <array>
${s.program.map((a) => `    ${str(a)}`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(s.env)
  .map(([k, v]) => `    <key>${xml(k)}</key>\n    ${str(v)}`)
  .join('\n')}
  </dict>
  <key>WorkingDirectory</key>
  ${str(s.home)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  ${str(s.log)}
  <key>StandardErrorPath</key>
  ${str(s.log)}
</dict>
</plist>
`
}

/**
 * One value for systemd, in quotes, with its own `%` doubled and a line break never allowed. In a command `$` is
 * doubled too; an `Environment=` line reads no `$`, so there it stays as it is.
 */
function unitValue(v: string, command = true): string {
  if (/[\n\r\0]/.test(v)) throw new Error('A value for the service can’t hold a line break.')
  const quoted = v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')
  return `"${command ? quoted.replace(/\$/g, '$$$$') : quoted}"`
}

export function systemdUnit(s: ServiceSpec): string {
  if (/[\n\r\0]/.test(s.home)) throw new Error('A value for the service can’t hold a line break.')
  return `[Unit]
Description=Sprawniej connector (gh sprawniej)

[Service]
ExecStart=${s.program.map((v) => unitValue(v)).join(' ')}
${Object.entries(s.env)
  .map(([k, v]) => `Environment=${unitValue(`${k}=${v}`, false)}`)
  .join('\n')}
WorkingDirectory=${s.home.replace(/%/g, '%%')}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
}

/** how to start it at login here; null where that isn't offered (Windows) */
export function plan(platform: string, s: ServiceSpec, o: { uid: number; configHome: string }): Plan | null {
  if (platform === 'darwin') {
    const file = `${s.home}/Library/LaunchAgents/${LABEL}.plist`
    return { file, contents: launchAgent(s), start: [['/bin/launchctl', 'bootstrap', `gui/${o.uid}`, file]], stop: [['/bin/launchctl', 'bootout', `gui/${o.uid}/${LABEL}`]], tidy: [] }
  }
  if (platform === 'linux') {
    return {
      file: `${o.configHome}/systemd/user/${UNIT}`,
      contents: systemdUnit(s),
      start: [
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', '--now', UNIT],
      ],
      stop: [['systemctl', '--user', 'disable', '--now', UNIT]],
      tidy: [['systemctl', '--user', 'daemon-reload']],
    }
  }
  return null
}

/** how the service runs this connector: the compiled program itself, or Bun with this script */
export function serviceProgram(o: { execPath: string; main: string; compiled: boolean; args: string[] }): string[] {
  return o.compiled ? [o.execPath, ...o.args] : [o.execPath, '--no-install', '--no-env-file', '--config=/dev/null', o.main, ...o.args]
}
