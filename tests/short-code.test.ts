import { describe, expect, test } from 'bun:test'
import { Pairings, type State } from '../pairings.ts'
import { newShortCode, readShortCode, SHORT_CODE, showShortCode } from '../protocol.ts'

function memory() {
  let s: State = { browsers: [] }
  return { load: () => structuredClone(s), save: (n: State) => void (s = structuredClone(n)), file: () => s }
}

describe('the short code', () => {
  test('is 8 letters and digits that can’t be mixed up', () => {
    for (let i = 0; i < 200; i++) {
      const c = newShortCode()
      expect(c).toHaveLength(SHORT_CODE.length)
      expect([...c].every((ch) => SHORT_CODE.alphabet.includes(ch))).toBe(true)
      expect(c).not.toMatch(/[ILOU]/)
    }
  })
  test('is different each time', () => expect(new Set(Array.from({ length: 200 }, newShortCode)).size).toBe(200))
  test('shows as two groups of four', () => expect(showShortCode('K7F2QXM9')).toBe('K7F2-QXM9'))

  test('reads back however it was typed', () => {
    expect(readShortCode('K7F2-QXM9')).toBe('K7F2QXM9')
    expect(readShortCode('k7f2qxm9')).toBe('K7F2QXM9')
    expect(readShortCode('  k7f2 qxm9 ')).toBe('K7F2QXM9')
    expect(readShortCode('K7F2–QXM9')).toBe('K7F2QXM9')
  })
  test('letters that look like digits read as the digits', () => {
    expect(readShortCode('O0IL-1234')).toBe('00111234')
    expect(readShortCode('oo1l-1234')).toBe('00111234')
  })
  test('anything else isn’t a code', () => {
    expect(readShortCode('')).toBeNull()
    expect(readShortCode('K7F2-QXM')).toBeNull()
    expect(readShortCode('K7F2-QXM99')).toBeNull()
    expect(readShortCode('K7F2-QXU9')).toBeNull()
    expect(readShortCode('K7F2/QXM9')).toBeNull()
    expect(readShortCode('https://example.com/#/connect/47615/abc')).toBeNull()
  })
})

describe('connecting with the short code', () => {
  test('a new link comes with a short code', () => {
    const p = new Pairings(memory())
    const { code, short } = p.newCodes('ana')
    expect(code.length).toBeGreaterThan(16)
    expect(readShortCode(short)).toBe(short)
  })

  test('the short code connects, as typed, once, and the link with it', () => {
    const p = new Pairings(memory())
    const { code, short } = p.newCodes('ana')
    expect(p.useCode(showShortCode(short).toLowerCase())).toBe('ana')
    expect(p.useCode(short)).toBeNull()
    expect(p.useCode(code)).toBeNull()
    expect(p.codeState(code)).toBe('used')
  })

  test('the link connects and the short code with it', () => {
    const p = new Pairings(memory())
    const { code, short } = p.newCodes('ana')
    expect(p.useCode(code)).toBe('ana')
    expect(p.useCode(short)).toBeNull()
  })

  test('only for ten minutes, as the link', () => {
    let now = 1_000_000
    const p = new Pairings(memory(), () => now)
    const { short } = p.newCodes('ana')
    now += 10 * 60_000 + 1
    expect(p.useCode(short)).toBeNull()
  })

  test('a newer link ends the short code of the one before', () => {
    const p = new Pairings(memory())
    const first = p.newCodes('ana')
    p.newCodes('ana')
    expect(p.useCode(first.short)).toBeNull()
  })

  test('after ten wrong tries the short code stops working, the link still does', () => {
    const p = new Pairings(memory())
    const { code, short } = p.newCodes('ana')
    const wrong = short === '00000000' ? '11111111' : '00000000'
    for (let i = 0; i < 10; i++) expect(p.useCode(wrong)).toBeNull()
    expect(p.useCode(short)).toBeNull()
    expect(p.useCode(code)).toBe('ana')
  })

  test('nine wrong tries leave it working', () => {
    const p = new Pairings(memory())
    const { short } = p.newCodes('ana')
    const wrong = short === '00000000' ? '11111111' : '00000000'
    for (let i = 0; i < 9; i++) p.useCode(wrong)
    expect(p.useCode(short)).toBe('ana')
  })

  test('the file keeps no short code itself, only what checks it', () => {
    const m = memory()
    const p = new Pairings(m)
    const { short } = p.newCodes('ana')
    expect(JSON.stringify(m.file())).not.toContain(short)
  })

  test('the plain newCode still gives the link’s code', () => {
    const p = new Pairings(memory())
    expect(p.useCode(p.newCode('ana'))).toBe('ana')
  })
})
