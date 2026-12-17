/** Choices `gh sprawniej` makes as it starts, kept apart so they can be tested. */

/** whether to make a connect link right away */
export function linkAtStart(o: { terminal: boolean; paired: boolean }): boolean {
  return o.terminal || !o.paired
}

/** the command that stops the connector this run started, with the same address and port it was given */
export function stopCommand(o: { app: string; port: number; defaultApp: string; defaultPort: number }): string {
  return ['gh sprawniej stop', ...(o.app !== o.defaultApp ? ['--app', o.app] : []), ...(o.port !== o.defaultPort ? ['--port', String(o.port)] : [])].join(' ')
}
