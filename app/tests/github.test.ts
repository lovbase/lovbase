import { expect, test } from 'bun:test'
import { starLabel } from '../src/lib/github'

test('the star count appears once it is worth showing, and never rounds up', () => {
  expect(starLabel(Number(undefined))).toBeNull()
  expect(starLabel(Number(''))).toBeNull()
  expect(starLabel(49)).toBeNull()
  expect(starLabel(50)).toBe('50')
  expect(starLabel(999)).toBe('999')
  expect(starLabel(1000)).toBe('1k')
  expect(starLabel(1999)).toBe('1.9k')
  expect(starLabel(12_340)).toBe('12.3k')
})
