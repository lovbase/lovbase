import { z } from 'zod'
import { tables, type InventoryData, type Row as InventoryRow } from '../../inventory'
import type { ProjectDatabase, Row } from '../database'
import type { TemplateHandler } from './index'
import { all, CREATED_AT, decimal, describeTables, fail, first, insert, once, readTables, update } from './util'

// ── Inventory & Purchasing ──

const DDL = [
  `CREATE TABLE categories (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    name TEXT, name_en TEXT)`,
  `CREATE TABLE suppliers (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    name TEXT, name_en TEXT, contact TEXT, email TEXT, phone TEXT,
    lead_days NUMERIC, archived BOOLEAN NOT NULL DEFAULT 0)`,
  `CREATE TABLE locations (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    name TEXT, name_en TEXT, parent_id TEXT REFERENCES locations(id),
    archived BOOLEAN NOT NULL DEFAULT 0)`,
  `CREATE TABLE products (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    name TEXT, name_en TEXT, sku TEXT NOT NULL UNIQUE, description TEXT, unit TEXT,
    category_id TEXT REFERENCES categories(id), supplier_id TEXT REFERENCES suppliers(id),
    cost NUMERIC, price NUMERIC, reorder_point NUMERIC, reorder_quantity NUMERIC,
    archived BOOLEAN NOT NULL DEFAULT 0,
    CHECK (cost >= 0 AND price >= 0 AND reorder_point >= 0 AND reorder_quantity >= 0))`,
  `CREATE TABLE balances (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    product_id TEXT NOT NULL REFERENCES products(id), location_id TEXT NOT NULL REFERENCES locations(id),
    quantity NUMERIC NOT NULL CHECK (quantity >= 0),
    UNIQUE (product_id, location_id))`,
  `CREATE TABLE orders (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    number TEXT UNIQUE, supplier_id TEXT REFERENCES suppliers(id),
    status TEXT CHECK (status IN ('draft','submitted','partial','received','cancelled')),
    expected_at DATE, notes TEXT)`,
  `CREATE TABLE order_items (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    order_id TEXT REFERENCES orders(id), product_id TEXT REFERENCES products(id),
    location_id TEXT REFERENCES locations(id),
    quantity NUMERIC, received NUMERIC, cost NUMERIC,
    CHECK (quantity > 0 AND received >= 0 AND received <= quantity AND cost >= 0))`,
  `CREATE TABLE movements (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    product_id TEXT REFERENCES products(id), location_id TEXT REFERENCES locations(id),
    destination_id TEXT REFERENCES locations(id), order_id TEXT REFERENCES orders(id),
    kind TEXT, quantity NUMERIC, note TEXT)`,
  `CREATE INDEX movements_product_created ON movements(product_id, created_at)`,
]

const LABELS: [string, string, Record<string, string[]>?][] = [
  ['categories', '分类'],
  ['suppliers', '供应商'],
  ['locations', '库位'],
  ['products', '商品'],
  ['balances', '库位库存'],
  ['orders', '采购单', { status: ['draft', 'submitted', 'partial', 'received', 'cancelled'] }],
  ['order_items', '采购明细'],
  ['movements', '库存流水', { kind: ['received', 'shipped', 'adjusted', 'transferred'] }],
]

const PRODUCT_NAMES = [
  ['再生纸笔记本', 'Recycled notebook'],
  ['桌面收纳盒', 'Desk tray'],
  ['中性笔套装', 'Gel pens'],
  ['A4 打印纸', 'A4 paper'],
  ['便签本', 'Sticky notes'],
  ['文件夹', 'Document folder'],
  ['订书机', 'Stapler'],
  ['白板笔', 'Whiteboard markers'],
  ['长尾夹', 'Binder clips'],
  ['标签纸', 'Label sheets'],
  ['无线键盘', 'Wireless keyboard'],
  ['人体工学鼠标', 'Ergonomic mouse'],
  ['USB 扩展坞', 'USB hub'],
  ['显示器支架', 'Monitor stand'],
  ['充电线', 'Charging cable'],
  ['桌面台灯', 'Task light'],
  ['移动电源', 'Power bank'],
  ['会议耳机', 'Meeting headset'],
  ['网络摄像头', 'Webcam'],
  ['电源插座', 'Power strip'],
  ['超细纤维抹布', 'Microfiber cloth'],
  ['洗手液', 'Hand soap'],
  ['垃圾袋', 'Waste bags'],
  ['清洁喷雾', 'Cleaning spray'],
  ['一次性手套', 'Disposable gloves'],
  ['清洁海绵', 'Cleaning sponge'],
  ['地板清洁剂', 'Floor cleaner'],
  ['纸巾', 'Paper towels'],
  ['玻璃清洁剂', 'Glass cleaner'],
  ['拖把替换头', 'Mop refill'],
]

function seed(db: ProjectDatabase, now: Date) {
  const day = 86400000
  const add = (table: string, values: Record<string, unknown>, at = now) =>
    insert(db, table, { created_at: at.toISOString(), ...values })
  const categories = [
    ['办公用品', 'Office'],
    ['电子设备', 'Electronics'],
    ['清洁用品', 'Cleaning'],
  ].map(([name, name_en]) => add('categories', { name, name_en }))
  const suppliers = [
    ['青禾商贸', 'Greenfield Supply'],
    ['星桥科技', 'Starbridge Tech'],
    ['洁源用品', 'Clearwater Goods'],
    ['北岸工业', 'Northshore Industrial'],
  ].map(([name, name_en], i) =>
    add('suppliers', {
      name, name_en, contact: 'Demo', email: `supplier${i + 1}@example.invalid`, phone: '—', lead_days: i + 3, archived: false,
    }),
  )
  const warehouse = add('locations', { name: '中央仓库', name_en: 'Central warehouse', archived: false })
  const locations = [
    add('locations', { name: 'A 区货架', name_en: 'Zone A shelves', parent_id: warehouse, archived: false }),
    add('locations', { name: 'B 区货架', name_en: 'Zone B shelves', parent_id: warehouse, archived: false }),
    add('locations', { name: '城市门店', name_en: 'City store', archived: false }),
  ]
  const products = PRODUCT_NAMES.map(([name, name_en], i) => {
    const cost = 8 + ((i * 17) % 140)
    const id = add('products', {
      name, name_en, sku: `LB-${1001 + i}`, description: '', unit: 'each',
      category_id: categories[Math.floor(i / 10)], supplier_id: suppliers[i % 4],
      cost, price: cost * 1.5, reorder_point: 10, reorder_quantity: 20, archived: false,
    })
    const location = locations[i % 3]
    const quantity = i % 6 === 0 ? 0 : i % 3 === 0 ? 6 : 35 + i
    add('balances', { product_id: id, location_id: location, quantity })
    add('movements', { product_id: id, location_id: location, kind: 'received', quantity: quantity + 12, note: 'Opening stock / 期初库存' },
      new Date(now.getTime() - 32 * day))
    for (let j = 0; j < 3; j++)
      add('movements', { product_id: id, location_id: location, kind: 'shipped', quantity: 4, note: 'Sample order / 示例订单' },
        new Date(now.getTime() - (2 + j * 8 + (i % 4)) * day))
    return id
  })
  for (const [i, status] of ['draft', 'submitted', 'partial', 'received', 'cancelled'].entries()) {
    const order = add('orders', {
      number: `PO-${now.getFullYear()}-${String(i + 1).padStart(3, '0')}`,
      supplier_id: suppliers[i % 4],
      status,
      expected_at: new Date(now.getTime() + (i - 2) * day).toISOString(),
      notes: 'Sample purchase / 示例采购',
    })
    const p = i % 4
    const received = status === 'received' ? 20 : status === 'partial' ? 8 : 0
    add('order_items', {
      order_id: order, product_id: products[p], location_id: locations[p % 3], quantity: 20, received, cost: 8 + ((p * 17) % 140),
    })
    if (received) {
      all(db, 'UPDATE balances SET quantity = quantity + ? WHERE product_id=?', [received, products[p]])
      add('movements', {
        product_id: products[p], location_id: locations[p % 3], order_id: order, kind: 'received', quantity: received, note: 'Purchase receipt / 采购收货',
      })
    }
  }
}

// ── Commands ──

const uuid = z.string().uuid()
const optionalId = uuid.nullable().optional()
const numeric = z.coerce.number().finite().nonnegative().max(1e12)
const positive = numeric.refine((n) => n > 0)
const name = z.string().trim().min(1).max(160)
const named = { name, name_en: z.string().max(160).default(''), archived: z.boolean().default(false) }
const product = z.object({
  ...named,
  sku: name,
  description: z.string().max(2000).default(''),
  unit: z.string().max(30).default('each'),
  category_id: optionalId,
  supplier_id: optionalId,
  cost: numeric,
  price: numeric,
  reorder_point: numeric,
  reorder_quantity: numeric,
})
const supplier = z.object({
  ...named,
  contact: z.string().max(160).default(''),
  email: z.string().max(200).default(''),
  phone: z.string().max(80).default(''),
  lead_days: numeric.max(365),
})
const location = z.object({ ...named, parent_id: optionalId })
const line = z.object({ product_id: uuid, location_id: uuid, quantity: positive, cost: numeric })
export const inventoryCommand = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('save'),
    requestId: uuid,
    table: z.enum(['products', 'suppliers', 'locations']),
    id: uuid.optional(),
    values: z.record(z.string(), z.unknown()),
  }),
  z.object({ action: z.literal('import'), requestId: uuid, products: z.array(product).min(1).max(500) }),
  z.object({
    action: z.literal('movement'),
    requestId: uuid,
    kind: z.enum(['received', 'shipped', 'adjusted', 'transferred']),
    productId: uuid,
    locationId: uuid,
    destinationId: optionalId,
    quantity: numeric,
    note: z.string().max(1000).default(''),
  }),
  z.object({
    action: z.literal('order'),
    requestId: uuid,
    id: uuid.optional(),
    supplierId: uuid,
    expectedAt: z.string().datetime(),
    notes: z.string().max(2000).default(''),
    items: z.array(line).min(1).max(100),
  }),
  z.object({ action: z.literal('status'), requestId: uuid, id: uuid, status: z.enum(['submitted', 'cancelled']) }),
  z.object({
    action: z.literal('receive'),
    requestId: uuid,
    id: uuid,
    items: z.array(z.object({ id: uuid, quantity: positive })).min(1).max(100),
  }),
])
export type InventoryCommand = z.input<typeof inventoryCommand>

const shortId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 4).toUpperCase()

function run(db: ProjectDatabase, input: z.infer<typeof inventoryCommand>): { id?: string; count?: number } {
  const get = (t: string, id: string, active = false): Row => {
    const row = first(db, `SELECT * FROM "${t}" WHERE id=?`, [id])
    if (!row || (active && row.archived)) fail('record_unavailable')
    return row!
  }
  /** Stock never goes below zero; decimals are exact to 15 significant digits. */
  const change = (productId: string, locationId: string, delta: number) => {
    const row = first(db, 'SELECT id, quantity FROM balances WHERE product_id=? AND location_id=?', [productId, locationId])
    const next = decimal(Number(row?.quantity ?? 0) + delta)
    if (next < 0) fail('insufficient_stock')
    if (row) update(db, 'balances', String(row.id), { quantity: next })
    else insert(db, 'balances', { product_id: productId, location_id: locationId, quantity: next })
  }
  const save = (t: 'products' | 'suppliers' | 'locations', values: Record<string, unknown>, id?: string): string => {
    const p = { products: product, suppliers: supplier, locations: location }[t].safeParse(values)
    if (!p.success) fail('invalid_input')
    const row = p.data as Record<string, unknown>
    if (id) get(t, id)
    if (row.supplier_id) get('suppliers', String(row.supplier_id), true)
    if (row.category_id) get('categories', String(row.category_id))
    if (t === 'locations' && row.parent_id) {
      let parent: string | null = String(row.parent_id)
      const seen = new Set<string>(id ? [id] : [])
      while (parent) {
        if (seen.has(parent)) fail('location_cycle')
        seen.add(parent)
        const found = get('locations', parent, true)
        parent = found.parent_id ? String(found.parent_id) : null
      }
    }
    if (t === 'locations' && row.archived && id) {
      const used = all(db,
        'SELECT 1 FROM balances WHERE location_id=? AND quantity>0 UNION ALL SELECT 1 FROM locations WHERE parent_id=? AND archived=0',
        [id, id])
      if (used.length) fail('location_in_use')
    }
    if (!id) return insert(db, t, row)
    update(db, t, id, row)
    return id
  }

  switch (input.action) {
    case 'save':
      return { id: save(input.table, input.values, input.id) }
    case 'import':
      for (const row of input.products) save('products', row)
      return { count: input.products.length }
    case 'movement': {
      get('products', input.productId, true)
      get('locations', input.locationId, true)
      if (input.kind !== 'adjusted' && input.quantity <= 0) fail('positive_quantity')
      let delta = input.quantity
      if (input.kind === 'shipped' || input.kind === 'transferred') delta = -input.quantity
      if (input.kind === 'adjusted') {
        const balance = first(db, 'SELECT quantity FROM balances WHERE product_id=? AND location_id=?', [input.productId, input.locationId])
        delta = decimal(input.quantity - Number(balance?.quantity ?? 0))
      }
      if (input.kind === 'transferred') {
        if (!input.destinationId || input.destinationId === input.locationId) fail('invalid_destination')
        get('locations', input.destinationId!, true)
        change(input.productId, input.destinationId!, input.quantity)
      }
      change(input.productId, input.locationId, delta)
      return {
        id: insert(db, 'movements', {
          product_id: input.productId,
          location_id: input.locationId,
          destination_id: input.kind === 'transferred' ? input.destinationId : null,
          kind: input.kind,
          quantity: input.kind === 'adjusted' ? delta : input.quantity,
          note: input.note,
        }),
      }
    }
    case 'order': {
      get('suppliers', input.supplierId, true)
      if (input.id && get('orders', input.id).status !== 'draft') fail('invalid_status')
      for (const item of input.items) {
        if (get('products', item.product_id, true).supplier_id !== input.supplierId) fail('supplier_mismatch')
        get('locations', item.location_id, true)
      }
      const expectedAt = new Date(input.expectedAt).toISOString()
      const id = input.id ?? insert(db, 'orders', {
        number: `PO-${Date.now().toString(36).toUpperCase()}-${shortId()}`,
        supplier_id: input.supplierId,
        status: 'draft',
        expected_at: expectedAt,
        notes: input.notes,
      })
      if (input.id) {
        update(db, 'orders', id, { supplier_id: input.supplierId, expected_at: expectedAt, notes: input.notes })
        all(db, 'DELETE FROM order_items WHERE order_id=?', [id])
      }
      for (const item of input.items) insert(db, 'order_items', { ...item, order_id: id, received: 0 })
      return { id }
    }
    case 'status': {
      const order = get('orders', input.id)
      const allowed = input.status === 'submitted' ? ['draft'] : ['draft', 'submitted', 'partial']
      if (!allowed.includes(String(order.status))) fail('invalid_status')
      update(db, 'orders', input.id, { status: input.status })
      return { id: input.id }
    }
    case 'receive': {
      const order = get('orders', input.id)
      if (!['submitted', 'partial'].includes(String(order.status))) fail('invalid_status')
      if (new Set(input.items.map((i) => i.id)).size !== input.items.length) fail('duplicate_item')
      for (const item of input.items) {
        const row = get('order_items', item.id)
        if (row.order_id !== input.id) fail('over_receipt')
        get('products', String(row.product_id), true)
        get('locations', String(row.location_id), true)
        const received = decimal(Number(row.received) + item.quantity)
        if (received > Number(row.quantity)) fail('over_receipt')
        update(db, 'order_items', item.id, { received })
        change(String(row.product_id), String(row.location_id), item.quantity)
        insert(db, 'movements', {
          product_id: row.product_id,
          location_id: row.location_id,
          order_id: input.id,
          kind: 'received',
          quantity: item.quantity,
          note: order.number,
        })
      }
      const remaining = all(db, 'SELECT 1 FROM order_items WHERE order_id=? AND received<quantity', [input.id])
      update(db, 'orders', input.id, { status: remaining.length ? 'partial' : 'received' })
      return { id: input.id }
    }
  }
}

const BOOLEAN = new Set(['archived'])

export const inventory: TemplateHandler = {
  install(db, { now }) {
    for (const sql of DDL) db.engine.exec(sql)
    describeTables(db, LABELS)
    seed(db, now)
  },
  read(db, { readOnly }): InventoryData {
    const data = readTables(db, tables, (row) =>
      Object.fromEntries(Object.entries(row).map(([k, v]) => [k, BOOLEAN.has(k) ? !!v : v])),
    )
    return { ...(data as Record<(typeof tables)[number], InventoryRow[]>), readOnly }
  },
  command(db, raw) {
    const parsed = inventoryCommand.safeParse(raw)
    if (!parsed.success) fail('invalid_input')
    const input = parsed.data!
    try {
      return once(db, 'inventory', input.requestId, input, () => run(db, input))
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) fail('duplicate_sku')
      throw err
    }
  },
}
