// Terminal output arrives as a window of the newest lines, not as deltas. This finds the lines a
// reader has not seen yet, so the watcher redacts each line once.

/**
 * Lines of `current` that are past the overlap with `previous`.
 * No overlap (a cleared screen or a restarted shell) means every line is new.
 */
export function freshLines(previous: readonly string[], current: readonly string[]): string[] {
  if (current.length === 0) return []
  if (previous.length === 0) return [...current]
  const limit = Math.min(previous.length, current.length)
  for (let size = limit; size > 0; size -= 1) {
    let same = true
    for (let index = 0; index < size; index += 1) {
      if (previous[previous.length - size + index] !== current[index]) {
        same = false
        break
      }
    }
    if (same) return current.slice(size)
  }
  return [...current]
}
