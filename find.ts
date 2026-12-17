/** Finding a program by name on the PATH, only in folders named in full: never in the folder the connector was started from. */
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export function findProgram(name: string, path = process.env.PATH ?? '', platform = process.platform): string | undefined {
  const names = platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name]
  for (const dir of path.split(delimiter)) {
    // "." or an empty entry means the current folder, which may be someone else's
    if (!dir || !isAbsolute(dir)) continue
    for (const n of names) {
      const file = join(dir, n)
      try {
        if (!statSync(file).isFile()) continue
        if (platform !== 'win32') accessSync(file, constants.X_OK)
        return file
      } catch {
        /* not here */
      }
    }
  }
  return undefined
}
