import { describe, expect, test } from 'bun:test'
import { linkAtStart, stopCommand } from '../flow.ts'

describe('a connect link as gh sprawniej starts', () => {
  test('in a terminal, always: the person ran it to connect this browser, whatever else is connected', () => {
    expect(linkAtStart({ terminal: true, paired: false })).toBe(true)
    expect(linkAtStart({ terminal: true, paired: true })).toBe(true)
  })
  test('run by a script with nothing connected yet: one, so the browser can connect', () => expect(linkAtStart({ terminal: false, paired: false })).toBe(true))
  test('run by a script with a browser connected already: none', () => expect(linkAtStart({ terminal: false, paired: true })).toBe(false))
})

describe('how to stop the connector, said as the link closes', () => {
  const D = { defaultApp: 'https://mikolajpochec.github.io/sprawniej/', defaultPort: 47615 }
  test('started plainly: plain', () => expect(stopCommand({ ...D, app: D.defaultApp, port: 47615 })).toBe('gh sprawniej stop'))
  test('started for another address: with that address', () =>
    expect(stopCommand({ ...D, app: 'http://localhost:5173/', port: 47615 })).toBe('gh sprawniej stop --app http://localhost:5173/'))
  test('on another port: with that port', () => expect(stopCommand({ ...D, app: D.defaultApp, port: 47616 })).toBe('gh sprawniej stop --port 47616'))
  test('both: both, as they were given', () =>
    expect(stopCommand({ ...D, app: 'http://localhost:5173/', port: 47616 })).toBe('gh sprawniej stop --app http://localhost:5173/ --port 47616'))
})
