import { describe, expect, test } from 'bun:test'
import { answered, colorOn, colors, detail, note, question, rows, visible } from '../style.ts'

const ESC = '\x1b['

describe('when the connector uses colour', () => {
  test('in a terminal', () => expect(colorOn({ isTTY: true }, {})).toBe(true))
  test('not when the output goes to a file or another program', () => expect(colorOn({ isTTY: false }, {})).toBe(false))
  test('not with NO_COLOR', () => expect(colorOn({ isTTY: true }, { NO_COLOR: '1' })).toBe(false))
  test('an empty NO_COLOR doesn’t count', () => expect(colorOn({ isTTY: true }, { NO_COLOR: '' })).toBe(true))
  test('not with TERM=dumb', () => expect(colorOn({ isTTY: true }, { TERM: 'dumb' })).toBe(false))
  test('FORCE_COLOR turns it on, also without a terminal', () => expect(colorOn({ isTTY: false }, { FORCE_COLOR: '1' })).toBe(true))
  test('FORCE_COLOR=0 turns it off', () => expect(colorOn({ isTTY: true }, { FORCE_COLOR: '0' })).toBe(false))
  test('NO_COLOR wins over FORCE_COLOR', () => expect(colorOn({ isTTY: true }, { NO_COLOR: '1', FORCE_COLOR: '1' })).toBe(false))
})

describe('colours', () => {
  test('off, the text is left as it is', () => {
    const c = colors(false)
    for (const paint of [c.bold, c.dim, c.cyan, c.green, c.yellow, c.red]) expect(paint('hi')).toBe('hi')
  })
  test('on, the text is wrapped in codes and shows the same', () => {
    const c = colors(true)
    for (const paint of [c.bold, c.dim, c.cyan, c.green, c.yellow, c.red]) {
      expect(paint('hi')).toContain(ESC)
      expect(visible(paint('hi'))).toBe('hi')
    }
  })
  test('one inside another still shows the plain text', () => {
    const c = colors(true)
    expect(visible(c.bold(`a ${c.cyan('b')} c`))).toBe('a b c')
  })
})

describe('rows', () => {
  test('short text is one row', () => expect(rows('hello', 80)).toBe(1))
  test('text that wraps takes more', () => expect(rows('x'.repeat(81), 80)).toBe(2))
  test('exactly the width is one row', () => expect(rows('x'.repeat(80), 80)).toBe(1))
  test('colour codes take no room', () => expect(rows(colors(true).cyan('x'.repeat(80)), 80)).toBe(1))
  test('each line counts', () => expect(rows('a\n' + 'x'.repeat(100), 80)).toBe(3))
  test('an empty line is a row', () => expect(rows('a\n\nb', 80)).toBe(3))
  test('an unknown width counts lines only', () => expect(rows('x'.repeat(500), 0)).toBe(1))
})

describe('a question', () => {
  test('shows the answer Enter gives in capitals', () => {
    expect(visible(question(colors(false), 'Start it?', true))).toContain('Y/n')
    expect(visible(question(colors(false), 'Start it?', false))).toContain('y/N')
  })
  test('starts with a mark and ends ready for the answer', () => {
    const q = visible(question(colors(true), 'Start it?', true))
    expect(q.startsWith('? Start it?')).toBe(true)
    expect(q.endsWith(' ')).toBe(true)
  })
  test('the hint goes on its own line before the answer', () => {
    const q = visible(question(colors(false), 'Start it?', true, 'So it always saves.'))
    expect(q.split('\n')).toHaveLength(2)
    expect(q.split('\n')[1]).toContain('So it always saves.')
  })
  test('once answered it says the answer in words', () => {
    expect(visible(answered(colors(false), 'Start it?', true))).toMatch(/Start it\?.*Yes$/)
    expect(visible(answered(colors(false), 'Start it?', false))).toMatch(/Start it\?.*No$/)
  })
  test('in colour, a yes is green', () => expect(answered(colors(true), 'Start it?', true)).toContain(colors(true).green('✔')))
})

describe('notes', () => {
  const c = colors(false)
  test('each kind has its own mark', () => {
    const marks = (['ok', 'warn', 'error', 'info'] as const).map((k) => visible(note(c, k, 'x')).split(' ')[0])
    expect(new Set(marks).size).toBe(4)
  })
  test('the text stays as it is', () => expect(visible(note(c, 'ok', 'It runs now.'))).toEndWith('It runs now.'))
  test('an error is red in colour', () => expect(note(colors(true), 'error', 'x')).toContain(colors(true).red('✖')))
})

describe('what came of an answer', () => {
  const c = colors(false)
  test('hangs under the answer, indented, so it doesn’t read as a step of its own', () => {
    const d = visible(detail(c, 'ok', 'It runs now.'))
    expect(d.startsWith('  ')).toBe(true)
    expect(d).toContain('└')
    expect(d.endsWith('It runs now.')).toBe(true)
  })
  test('without the marks a step gets', () => {
    for (const kind of ['ok', 'warn'] as const) expect(visible(detail(c, kind, 'x'))).not.toMatch(/[✔✖]/)
  })
  test('done is quiet, a problem stands out', () => {
    const on = colors(true)
    expect(detail(on, 'ok', 'x')).toBe(on.dim(visible(detail(c, 'ok', 'x'))))
    expect(detail(on, 'warn', 'x')).toContain(on.yellow('x'))
  })
})
