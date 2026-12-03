import { describe, expect, test } from 'bun:test'
import { ProjectDatabase } from '../src/projectdb/database'
import { LocalEngine } from '../src/projectdb/local'
import { dispatch } from '../src/projectdb/ops'
import type { InventoryData } from '../src/inventory'
import type { Product3dData, Product3dResult } from '../src/product-3d'

const fresh = (template: string) => {
  const db = new ProjectDatabase(new LocalEngine(':memory:'))
  dispatch(db, { op: 'template', template, action: 'install', locale: 'zh' })
  return db
}
const read = <T>(db: ProjectDatabase, template: string, readOnly = false) =>
  dispatch(db, { op: 'template', template, action: 'read', readOnly }).result as T
const command = <T = { id?: string; count?: number }>(db: ProjectDatabase, template: string, input: unknown) =>
  dispatch(db, { op: 'template', template, action: 'command', input }).result as T
const rid = () => crypto.randomUUID()

describe('inventory on SQLite', () => {
  test('installs labelled tables and the sample dataset', () => {
    const db = fresh('inventory')
    const data = read<InventoryData>(db, 'inventory', true)
    expect(data.readOnly).toBe(true)
    expect(data.products).toHaveLength(30)
    expect(data.suppliers).toHaveLength(4)
    expect(data.locations).toHaveLength(4)
    expect(data.orders.map((o) => o.status).sort()).toEqual(['cancelled', 'draft', 'partial', 'received', 'submitted'])
    expect(data.products[0]!.archived).toBe(false)
    const { entities } = db.describe()
    expect(entities.map((e) => e.name)).toContain('商品')
    const orders = entities.find((e) => e.dbName === 'orders')!
    expect(orders.fields.find((f) => f.dbName === 'status')).toMatchObject({ type: 'select' })
    expect(orders.fields.find((f) => f.dbName === 'supplier_id')).toMatchObject({ type: 'link', linkTo: 'suppliers' })
    expect(entities.some((e) => e.dbName.startsWith('_lovbase'))).toBe(false)
  })

  test('movements: idempotent replay, conflicts, stock floor and transfers', () => {
    const db = fresh('inventory')
    const data = read<InventoryData>(db, 'inventory')
    const balance = data.balances.find((b) => Number(b.quantity) > 10)!
    const [from, to] = [String(balance.location_id), String(data.locations.find((l) => l.id !== balance.location_id && !l.archived)!.id)]
    const ship = { action: 'movement', requestId: rid(), kind: 'shipped', productId: balance.product_id, locationId: from, quantity: 1 }
    const first = command(db, 'inventory', ship)
    expect(command(db, 'inventory', ship)).toEqual(first)
    expect(() => command(db, 'inventory', { ...ship, quantity: 2 })).toThrow('request_conflict')
    const qty = (product: unknown, location: string) =>
      Number(read<InventoryData>(db, 'inventory').balances.find((b) => b.product_id === product && b.location_id === location)?.quantity ?? 0)
    const start = Number(balance.quantity)
    expect(qty(balance.product_id, from)).toBe(start - 1)

    expect(() => command(db, 'inventory', { ...ship, requestId: rid(), quantity: 1e6 })).toThrow('insufficient_stock')
    expect(qty(balance.product_id, from)).toBe(start - 1)

    command(db, 'inventory', { action: 'movement', requestId: rid(), kind: 'transferred', productId: balance.product_id, locationId: from, destinationId: to, quantity: 0.1 })
    command(db, 'inventory', { action: 'movement', requestId: rid(), kind: 'transferred', productId: balance.product_id, locationId: from, destinationId: to, quantity: 0.2 })
    expect(qty(balance.product_id, to)).toBe(0.3)
    expect(qty(balance.product_id, from)).toBe(start - 1.3)
    expect(() =>
      command(db, 'inventory', { action: 'movement', requestId: rid(), kind: 'transferred', productId: balance.product_id, locationId: from, destinationId: from, quantity: 1 }),
    ).toThrow('invalid_destination')

    command(db, 'inventory', { action: 'movement', requestId: rid(), kind: 'adjusted', productId: balance.product_id, locationId: from, quantity: 5 })
    expect(qty(balance.product_id, from)).toBe(5)
    expect(() => command(db, 'inventory', { action: 'nope', requestId: rid() })).toThrow('invalid_input')
  })

  test('orders: draft, submit, partial and full receipt; duplicate SKUs and read-only', () => {
    const db = fresh('inventory')
    const data = read<InventoryData>(db, 'inventory')
    const product = data.products[0]!
    const location = String(data.locations.find((l) => l.parent_id)!.id)
    const other = data.suppliers.find((s) => s.id !== product.supplier_id)!
    const items = [{ product_id: product.id, location_id: location, quantity: 3, cost: 1 }]
    const expectedAt = new Date().toISOString()
    expect(() =>
      command(db, 'inventory', { action: 'order', requestId: rid(), supplierId: other.id, expectedAt, items }),
    ).toThrow('supplier_mismatch')
    const { id } = command(db, 'inventory', { action: 'order', requestId: rid(), supplierId: product.supplier_id, expectedAt, items })
    expect(() => command(db, 'inventory', { action: 'receive', requestId: rid(), id, items: [] })).toThrow('invalid_input')
    command(db, 'inventory', { action: 'status', requestId: rid(), id, status: 'submitted' })
    const item = read<InventoryData>(db, 'inventory').order_items.find((i) => i.order_id === id)!
    command(db, 'inventory', { action: 'receive', requestId: rid(), id, items: [{ id: item.id, quantity: 1 }] })
    expect(read<InventoryData>(db, 'inventory').orders.find((o) => o.id === id)!.status).toBe('partial')
    expect(() => command(db, 'inventory', { action: 'receive', requestId: rid(), id, items: [{ id: item.id, quantity: 5 }] })).toThrow('over_receipt')
    command(db, 'inventory', { action: 'receive', requestId: rid(), id, items: [{ id: item.id, quantity: 2 }] })
    expect(read<InventoryData>(db, 'inventory').orders.find((o) => o.id === id)!.status).toBe('received')
    expect(() => command(db, 'inventory', { action: 'status', requestId: rid(), id, status: 'cancelled' })).toThrow('invalid_status')

    const values = { name: 'Dup', sku: String(product.sku), cost: 1, price: 2, reorder_point: 0, reorder_quantity: 0 }
    expect(() => command(db, 'inventory', { action: 'save', requestId: rid(), table: 'products', values })).toThrow('duplicate_sku')
    expect(command(db, 'inventory', { action: 'import', requestId: rid(), products: [{ ...values, sku: 'NEW-1' }] })).toEqual({ count: 1 })

    const parent = String(data.locations.find((l) => !l.parent_id && data.locations.some((c) => c.parent_id === l.id))!.id)
    expect(() => command(db, 'inventory', { action: 'save', requestId: rid(), table: 'locations', id: parent, values: { name: 'X', parent_id: location } })).toThrow('location_cycle')
    expect(() => command(db, 'inventory', { action: 'save', requestId: rid(), table: 'locations', id: parent, values: { name: 'X', archived: true } })).toThrow('location_in_use')

    expect(() =>
      dispatch(db, { op: 'template', template: 'inventory', action: 'command', input: { action: 'status', requestId: rid(), id, status: 'cancelled' }, readOnly: true }),
    ).toThrow('read_only')
  })
})

describe('product-3d on SQLite', () => {
  test('quotes, saves, replays and rejects', () => {
    const db = fresh('product-3d')
    const data = read<Product3dData>(db, 'product-3d')
    expect(data.products).toHaveLength(1)
    expect(data.product_options).toHaveLength(7)
    expect(data.configurations).toHaveLength(2)
    expect(data.inquiries[0]!.snapshot.currency).toBe('CNY')
    expect(data.product_options.every((o) => o.enabled === true)).toBe(true)
    const product = data.products[0]!
    const seat = data.product_options.find((o) => o.part === 'seat' && o.price_cents > 0)!
    const frame = data.product_options.find((o) => o.part === 'frame')!
    const save = { action: 'save-configuration', requestId: rid(), name: 'Mine', productId: product.id, optionIds: [seat.id, frame.id], quantity: 3 }
    const saved = command<Product3dResult>(db, 'product-3d', save)
    expect(saved.quote!.total_cents).toBe((product.price_cents + seat.price_cents + frame.price_cents) * 3)
    expect(command(db, 'product-3d', save)).toEqual(saved)
    expect(() => command(db, 'product-3d', { ...save, quantity: 4 })).toThrow('request_conflict')
    expect(() => command(db, 'product-3d', { ...save, requestId: rid(), optionIds: [seat.id, seat.id] })).toThrow('invalid_options')

    command(db, 'product-3d', { action: 'update-option', requestId: rid(), id: seat.id, values: { ...seat, enabled: false } })
    expect(read<Product3dData>(db, 'product-3d').product_options.find((o) => o.id === seat.id)!.enabled).toBe(false)
    expect(() => command(db, 'product-3d', { ...save, requestId: rid() })).toThrow('option_unavailable')

    const inquiry = command<Product3dResult>(db, 'product-3d', {
      action: 'create-inquiry', requestId: rid(), contact: 'A', contactInfo: 'a@example.invalid', notes: '',
      productId: product.id, optionIds: [data.product_options.find((o) => o.part === 'seat' && o.id !== seat.id)!.id, frame.id], quantity: 1,
    })
    command(db, 'product-3d', { action: 'inquiry-status', requestId: rid(), id: inquiry.id, status: 'completed' })
    command(db, 'product-3d', { action: 'delete-configuration', requestId: rid(), id: saved.id })
    const after = read<Product3dData>(db, 'product-3d')
    expect(after.configurations.some((c) => c.id === saved.id)).toBe(false)
    expect(after.configuration_items.some((c) => c.configuration_id === saved.id)).toBe(false)
    expect(after.inquiries.find((i) => i.id === inquiry.id)!.status).toBe('completed')
    expect(() => command(db, 'product-3d', { action: 'inquiry-status', requestId: rid(), id: rid(), status: 'new' })).toThrow('record_unavailable')
  })
})

test('inkwave installs an empty database', () => {
  expect(fresh('inkwave').describe().entities).toEqual([])
})
