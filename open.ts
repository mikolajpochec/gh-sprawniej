/**
 * Opening the connect link in the browser without putting it in a program's arguments: other people on the same
 * computer can read those, and the link holds the code.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { findProgram } from './find.ts'

export interface Opener {
  cmd: string
  args: string[]
  /** given to the program on its input */
  input?: string
  /** written first, readable by the person only (Linux opens this page, which moves on to the link) */
  file?: { path: string; html: string }
}

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function opener(platform: string, url: string, dir: string): Opener {
  // macOS: AppleScript read from its input opens the address in the default browser
  if (platform === 'darwin') return { cmd: 'osascript', args: [], input: `open location "${url.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` }
  if (platform === 'win32') return { cmd: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', '-'], input: `Start-Process '${url.replace(/'/g, "''")}'\n` }
  // elsewhere the browser itself would get the address as an argument, so it gets a page that moves on to it
  const path = join(dir, 'connect.html')
  const to = html(url)
  return { cmd: 'xdg-open', args: [path], file: { path, html: `<!doctype html><meta http-equiv="refresh" content="0;url=${to}"><a href="${to}">Connect Sprawniej</a>\n` } }
}

/** folders holding a page opened on Linux, removed when the connector stops */
export const opened = new Set<string>()
export function tidyOpened(): void {
  for (const dir of opened) rmSync(dir, { recursive: true, force: true })
  opened.clear()
}

/** open it; failures are ignored, the link is in the terminal too */
export function openLink(url: string): void {
  const o = opener(process.platform, url, process.platform === 'darwin' || process.platform === 'win32' ? '' : mkdtempSync(join(tmpdir(), 'sprawniej-')))
  if (o.file) {
    writeFileSync(o.file.path, o.file.html, { mode: 0o600, flag: 'wx' })
    const dir = join(o.file.path, '..')
    opened.add(dir)
    // gone once the browser has read it (the code works for ten minutes anyway)
    setTimeout(() => {
      rmSync(dir, { recursive: true, force: true })
      opened.delete(dir)
    }, 60_000).unref()
  }
  // in full, so a program of the same name in the folder it was started from never runs
  const cmd =
    o.cmd === 'osascript' ? '/usr/bin/osascript' : o.cmd === 'powershell' ? win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : findProgram(o.cmd)
  if (!cmd) return
  const child = spawn(cmd, o.args, { stdio: [o.input ? 'pipe' : 'ignore', 'ignore', 'ignore'], detached: true })
  child.on('error', () => {})
  if (o.input) child.stdin?.end(o.input)
  child.unref()
}
