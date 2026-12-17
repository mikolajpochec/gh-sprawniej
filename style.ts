/** How the connector looks in a terminal: colours and symbols, off where they would only be noise. */

type Paint = (text: string) => string

export interface Colors {
  on: boolean
  bold: Paint
  dim: Paint
  cyan: Paint
  green: Paint
  yellow: Paint
  red: Paint
}

/** colours for a stream: off when it isn't a terminal, with NO_COLOR, or TERM=dumb; FORCE_COLOR turns them on */
export function colorOn(stream: { isTTY?: boolean }, env: Record<string, string | undefined>): boolean {
  if (env.NO_COLOR) return false
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== '0'
  if (env.TERM === 'dumb') return false
  return !!stream.isTTY
}

// each one turns itself off with its own code, so one inside another keeps the outer one going
const code = (open: number, close: number): Paint => (text) => `\x1b[${open}m${text.replaceAll(`\x1b[${close}m`, `\x1b[${close}m\x1b[${open}m`)}\x1b[${close}m`

export function colors(on: boolean): Colors {
  const plain: Paint = (text) => text
  if (!on) return { on, bold: plain, dim: plain, cyan: plain, green: plain, yellow: plain, red: plain }
  return { on, bold: code(1, 22), dim: code(2, 22), cyan: code(36, 39), green: code(32, 39), yellow: code(33, 39), red: code(31, 39) }
}

/** the text as it shows, without colour codes */
export function visible(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

/** how many rows the text takes in a terminal this wide */
export function rows(text: string, columns: number): number {
  return visible(text)
    .split('\n')
    .reduce((n, line) => n + (columns > 0 ? Math.max(1, Math.ceil(line.length / columns)) : 1), 0)
}

/** a yes or no question, the answer Enter gives in capitals, an optional hint under it */
export function question(c: Colors, q: string, yes: boolean, hint?: string): string {
  return `${c.cyan('?')} ${c.bold(q)}${hint ? `\n  ${c.dim(hint)}` : ''} ${c.dim(yes ? '(Y/n)' : '(y/N)')} ${c.cyan('›')} `
}

/** the question once answered */
export function answered(c: Colors, q: string, value: boolean): string {
  return `${value ? c.green('✔') : c.dim('✔')} ${c.bold(q)} ${c.dim('·')} ${c.cyan(value ? 'Yes' : 'No')}`
}

export type Kind = 'ok' | 'warn' | 'error' | 'info'

const marks: Record<Kind, (c: Colors) => string> = {
  ok: (c) => c.green('✔'),
  warn: (c) => c.yellow('!'),
  error: (c) => c.red('✖'),
  info: (c) => c.cyan('i'),
}

/** a line that says what happened */
export function note(c: Colors, kind: Kind, text: string): string {
  return `${marks[kind](c)} ${text}`
}

/** what came of the answer above it */
export function detail(c: Colors, kind: Kind, text: string): string {
  return kind === 'warn' || kind === 'error' ? `  ${c.dim('└')} ${(kind === 'warn' ? c.yellow : c.red)(text)}` : c.dim(`  └ ${text}`)
}
