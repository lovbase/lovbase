import { describe, expect, test } from 'bun:test'
import { listedTemplates } from '../src/templates'
import { FOCUS_TEAM, otherStarters, startersFor, teamChoices, teamKinds, teamProfileInput, templatesFor } from '../src/teams'

describe('team kinds', () => {
  test('ids are URL slugs, and every kind is complete in both languages', () => {
    for (const kind of teamKinds) {
      expect(kind.id).toMatch(/^[a-z]+(-[a-z]+)*$/)
      expect(kind.points).toHaveLength(3)
      expect(kind.starters).toHaveLength(3)
      const texts = [kind.name, kind.headline, kind.summary, ...kind.points.flatMap((p) => [p.title, p.body]), ...kind.starters.flatMap((s) => [s.title, s.prompt])]
      for (const text of texts) {
        expect(text.zh).toMatch(/[\u4e00-\u9fff]/)
        expect(text.en).not.toMatch(/[\u4e00-\u9fff]/)
      }
    }
  })

  test('they only recommend templates the gallery lists', () => {
    const listed = new Set<string>(listedTemplates.map((t) => t.id))
    for (const kind of [...teamKinds.map((k) => k.id), 'other']) {
      expect(templatesFor(kind).length).toBeGreaterThan(0)
      for (const id of templatesFor(kind)) expect(listed.has(id)).toBe(true)
    }
  })

  test('an account that has not said what it does gets the startup starting points', () => {
    expect(FOCUS_TEAM.id).toBe('startups')
    expect(startersFor(null)).toBe(FOCUS_TEAM.starters)
    expect(templatesFor(null)).toBe(FOCUS_TEAM.templates)
    expect(startersFor('other')).toBe(otherStarters)
  })

  test('only startups are offered, but an earlier choice stays selectable', () => {
    expect(teamChoices(null)).toEqual(['startups', 'other'])
    expect(teamChoices('wholesale')).toEqual(['startups', 'wholesale', 'other'])
  })

  test('profile text is one line', () => {
    expect(teamProfileInput.parse({ name: 'A\n\nB', kind: null, currency: null, about: '' }).name).toBe('A B')
  })
})
