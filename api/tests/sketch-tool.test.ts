import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { sketchBrief, sketchInput } from '../src/modules/agent/sketch-tool'

const sketch = sketchInput.parse({
  pages: [{
    title: 'Customers', file: 'src/pages/CustomersPage.tsx', action: 'New customer',
    blocks: [{ type: 'stats', labels: ['New this month'] }, { type: 'board', title: 'Pipeline', labels: ['Lead', 'Won'] }],
  }],
})

describe('the sketch of a first build', () => {
  test('its schema has no unions, which some gateways refuse', () => {
    expect(JSON.stringify(z.toJSONSchema(sketchInput, { io: 'input' }))).not.toMatch(/anyOf|oneOf|allOf/)
  })

  test('a build handed to the coding agent is told what the user has been shown', () => {
    const brief = sketchBrief(sketch)
    for (const said of ['Customers (src/pages/CustomersPage.tsx)', 'New customer', 'board "Pipeline": Lead, Won', 'stats: New this month']) expect(brief).toContain(said)
  })
})
