// The watcher reads a window of the newest output, so it needs the lines it has not seen.
import { assert, test } from 'orca/testing'

import { freshLines } from './tail'

test('returns only lines past the overlap', () => {
  assert.deepEqual(freshLines(['a', 'b', 'c'], ['a', 'b', 'c', 'd', 'e']), ['d', 'e'])
  assert.deepEqual(freshLines(['a', 'b', 'c'], ['b', 'c', 'd']), ['d'])
})

test('treats a cleared screen or a new shell as all new', () => {
  assert.deepEqual(freshLines(['old', 'output'], ['fresh', 'shell']), ['fresh', 'shell'])
  assert.deepEqual(freshLines([], ['only']), ['only'])
  assert.deepEqual(freshLines(['a'], []), [])
})

test('finds the longest overlap, so repeated lines are not re-reported', () => {
  assert.deepEqual(freshLines(['x', 'x', 'x'], ['x', 'x', 'x', 'x']), ['x'])
  assert.deepEqual(freshLines(['make', 'ok'], ['make', 'ok', 'make', 'ok']), ['make', 'ok'])
})
