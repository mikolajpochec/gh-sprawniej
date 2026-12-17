/** The GitHub CLI: who is signed in, and their key (kept in memory only, never written anywhere). */
import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { findProgram } from './find.ts'
import type { Gh } from './server.ts'

const run = promisify(execFile)
/** how long a key is remembered: a sign-out in gh counts within a minute */
export const REMEMBER = 60_000

// a key in the environment would win over the accounts gh is signed in to, and could belong to someone else
const { GH_TOKEN: _a, GITHUB_TOKEN: _b, ...env } = process.env

/** the GitHub CLI isn't on this computer */
export class GhMissing extends Error {
  constructor() {
    super('The GitHub CLI (gh) isn’t installed.')
  }
}

/** gh says where it is when it starts an extension (GH_PATH); otherwise it is looked for on the PATH */
function where(): string {
  const told = process.env.GH_PATH
  const found = told && isAbsolute(told) ? told : findProgram('gh')
  if (!found) throw new GhMissing()
  return found
}

async function gh(...args: string[]): Promise<string> {
  const program = where()
  const { stdout } = await run(program, args, { env, timeout: 15_000 }).catch((e: { code?: unknown }) => {
    // there a moment ago, gone now
    throw e.code === 'ENOENT' ? new GhMissing() : e
  })
  const out = stdout.trim()
  if (!out) throw new Error('gh gave no answer')
  return out
}

export function ghCli(): Gh {
  const known = new Map<string, { key: string; until: number }>()
  return {
    login: () => gh('api', 'user', '--hostname', 'github.com', '--jq', '.login'),
    token: async (login, fresh) => {
      const k = known.get(login)
      if (k && !fresh && Date.now() < k.until) return k.key
      known.delete(login)
      const key = await gh('auth', 'token', '--hostname', 'github.com', '--user', login)
      known.set(login, { key, until: Date.now() + REMEMBER })
      return key
    },
  }
}
