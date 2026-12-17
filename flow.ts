/** Choices `gh sprawniej` makes as it starts, kept apart so they can be tested. */

/** whether to make a connect link right away */
export function linkAtStart(o: { terminal: boolean; paired: boolean }): boolean {
  return o.terminal || !o.paired
}
