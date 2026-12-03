import { z } from 'zod'
import {
  MAX_PRICE_CENTS,
  MAX_QUANTITY,
  product3dTables,
  quoteProduct,
  type Product,
  type ProductOption,
  type Product3dData,
  type Product3dResult,
  type Quote,
} from '../../product-3d'
import type { ProjectDatabase, Row } from '../database'
import type { TemplateHandler } from './index'
import { all, CREATED_AT, describeTables, fail, first, insert, once, readTables, update } from './util'

// ── 3D Product Studio ──

const PRICE = `BETWEEN 0 AND ${MAX_PRICE_CENTS} AND price_cents = CAST(price_cents AS INTEGER)`
const HEX = '[0-9A-Fa-f]'.repeat(6)
const DDL = [
  `CREATE TABLE products (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    name TEXT, name_en TEXT, description TEXT, description_en TEXT, model TEXT,
    price_cents NUMERIC CHECK (price_cents ${PRICE}))`,
  `CREATE TABLE product_options (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    product_id TEXT REFERENCES products(id),
    part TEXT CHECK (part IN ('seat','frame')),
    name TEXT, name_en TEXT,
    color TEXT CHECK (color GLOB '#${HEX}'),
    roughness NUMERIC CHECK (roughness BETWEEN 0 AND 1),
    price_cents NUMERIC CHECK (price_cents ${PRICE}),
    enabled BOOLEAN NOT NULL DEFAULT 1)`,
  `CREATE TABLE configurations (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    product_id TEXT REFERENCES products(id), name TEXT,
    quantity NUMERIC CHECK (quantity BETWEEN 1 AND ${MAX_QUANTITY} AND quantity = CAST(quantity AS INTEGER)),
    snapshot TEXT)`,
  `CREATE TABLE configuration_items (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    configuration_id TEXT REFERENCES configurations(id), option_id TEXT REFERENCES product_options(id),
    UNIQUE (configuration_id, option_id))`,
  `CREATE TABLE inquiries (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    product_id TEXT REFERENCES products(id), contact TEXT, contact_info TEXT, notes TEXT,
    status TEXT CHECK (status IN ('new','following','completed','cancelled')),
    snapshot TEXT)`,
]

const LABELS: [string, string, Record<string, string[]>?][] = [
  ['products', '商品'],
  ['product_options', '配置选项', { part: ['seat', 'frame'] }],
  ['configurations', '配置方案'],
  ['configuration_items', '方案选项'],
  ['inquiries', '询价单', { status: ['new', 'following', 'completed', 'cancelled'] }],
]

function seed(db: ProjectDatabase, now: Date) {
  const created_at = now.toISOString()
  const product: Product = {
    id: crypto.randomUUID(),
    created_at,
    name: '弧 · 餐椅',
    name_en: 'Arc dining chair',
    description: '弧形靠背，温润实木与柔软织物。为日常相聚，留一个舒服的位置。',
    description_en: 'A curved back, warm timber and soft upholstery. A considered place for everyday gatherings.',
    model: 'atelier-chair-v1',
    price_cents: 168000,
  }
  insert(db, 'products', product)
  const specs: [ProductOption['part'], string, string, string, number, number][] = [
    ['seat', '燕麦白', 'Oat', '#d8cdb8', 0.92, 0],
    ['seat', '苔藓绿', 'Moss', '#687262', 0.9, 12000],
    ['seat', '陶土红', 'Clay', '#ae7059', 0.9, 12000],
    ['seat', '石墨灰', 'Graphite', '#454847', 0.88, 8000],
    ['frame', '天然橡木', 'Natural oak', '#b88b58', 0.5, 0],
    ['frame', '深色胡桃木', 'Walnut', '#684632', 0.46, 24000],
    ['frame', '烟熏橡木', 'Smoked oak', '#3e3932', 0.55, 18000],
  ]
  const options: ProductOption[] = specs.map(([part, name, name_en, color, roughness, price_cents]) => ({
    id: crypto.randomUUID(), created_at, product_id: product.id, part, name, name_en, color, roughness, price_cents, enabled: true,
  }))
  for (const option of options) insert(db, 'product_options', option)
  for (const [index, name] of ['餐厅灵感 / Dining room', '工作室会客区 / Studio lounge'].entries()) {
    const selected = [options[index]!, options[4 + index]!]
    const quote = quoteProduct(product, options, { productId: product.id, optionIds: selected.map((o) => o.id), quantity: index ? 6 : 2 })
    const id = insert(db, 'configurations', { created_at, product_id: product.id, name, quantity: quote.quantity, snapshot: JSON.stringify(quote) })
    for (const option of selected) insert(db, 'configuration_items', { created_at, configuration_id: id, option_id: option.id })
    insert(db, 'inquiries', {
      created_at,
      product_id: product.id,
      contact: index ? '示例工作室 / Sample Studio' : '示例客户 / Sample Customer',
      contact_info: `sample${index + 1}@example.invalid`,
      notes: '虚构演示数据 / Fictional sample inquiry',
      status: index ? 'following' : 'new',
      snapshot: JSON.stringify(quote),
    })
  }
}

// ── Commands ──

const uuid = z.string().uuid()
const displayName = z.string().trim().min(1).max(160)
const price = z.number().int().min(0).max(MAX_PRICE_CENTS)
const selection = {
  productId: uuid,
  optionIds: z.array(uuid).length(2),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
}
export const product3dCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save-configuration'), requestId: uuid, id: uuid.optional(), name: displayName, ...selection }),
  z.object({ action: z.literal('delete-configuration'), requestId: uuid, id: uuid }),
  z.object({
    action: z.literal('create-inquiry'),
    requestId: uuid,
    contact: displayName,
    contactInfo: z.string().trim().min(1).max(200),
    notes: z.string().max(2000),
    ...selection,
  }),
  z.object({
    action: z.literal('inquiry-status'),
    requestId: uuid,
    id: uuid,
    status: z.enum(['new', 'following', 'completed', 'cancelled']),
  }),
  z.object({
    action: z.literal('update-product'),
    requestId: uuid,
    id: uuid,
    values: z.object({
      name: displayName,
      name_en: displayName,
      description: z.string().max(2000),
      description_en: z.string().max(2000),
      price_cents: price,
    }),
  }),
  z.object({
    action: z.literal('update-option'),
    requestId: uuid,
    id: uuid,
    values: z.object({
      name: displayName,
      name_en: displayName,
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      roughness: z.number().min(0).max(1),
      price_cents: price,
      enabled: z.boolean(),
    }),
  }),
])

/** Rows as the template UI reads them: snapshots parsed, booleans as booleans. */
function decode(row: Row): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, k === 'snapshot' ? JSON.parse(String(v)) : k === 'enabled' ? !!v : v]),
  )
}

function run(db: ProjectDatabase, input: z.infer<typeof product3dCommand>): Product3dResult {
  const get = (t: string, id: string) => {
    const row = first(db, `SELECT * FROM "${t}" WHERE id=?`, [id])
    if (!row) fail('record_unavailable')
    return decode(row!)
  }
  switch (input.action) {
    case 'save-configuration':
    case 'create-inquiry': {
      const product = get('products', input.productId) as Product
      const options = all(db, 'SELECT * FROM product_options WHERE product_id=? ORDER BY id', [input.productId]).map(decode) as ProductOption[]
      let quote: Quote
      try {
        quote = quoteProduct(product, options, input)
      } catch (error) {
        return fail(error instanceof Error ? error.message : 'invalid_input')
      }
      if (input.action === 'create-inquiry') {
        const id = insert(db, 'inquiries', {
          product_id: product.id,
          contact: input.contact,
          contact_info: input.contactInfo,
          notes: input.notes,
          status: 'new',
          snapshot: JSON.stringify(quote),
        })
        return { id, quote }
      }
      const values = { product_id: product.id, name: input.name, quantity: input.quantity, snapshot: JSON.stringify(quote) }
      let id = input.id
      if (id) {
        if (get('configurations', id).product_id !== product.id) fail('invalid_options')
        update(db, 'configurations', id, values)
        all(db, 'DELETE FROM configuration_items WHERE configuration_id=?', [id])
      } else id = insert(db, 'configurations', values)
      for (const option of quote.options) insert(db, 'configuration_items', { configuration_id: id, option_id: option.id })
      return { id, quote }
    }
    case 'delete-configuration':
      get('configurations', input.id)
      all(db, 'DELETE FROM configuration_items WHERE configuration_id=?', [input.id])
      all(db, 'DELETE FROM configurations WHERE id=?', [input.id])
      return { id: input.id }
    case 'inquiry-status':
      get('inquiries', input.id)
      update(db, 'inquiries', input.id, { status: input.status })
      return { id: input.id }
    case 'update-product':
    case 'update-option': {
      const target = input.action === 'update-product' ? 'products' : 'product_options'
      get(target, input.id)
      update(db, target, input.id, input.values)
      return { id: input.id }
    }
  }
}

export const product3d: TemplateHandler = {
  install(db, { now }) {
    for (const sql of DDL) db.engine.exec(sql)
    describeTables(db, LABELS)
    seed(db, now)
  },
  read(db, { readOnly }): Product3dData {
    return { ...(readTables(db, product3dTables, decode) as unknown as Omit<Product3dData, 'readOnly'>), readOnly }
  },
  command(db, raw) {
    const parsed = product3dCommand.safeParse(raw)
    if (!parsed.success) fail('invalid_input')
    const input = parsed.data!
    return once(db, 'product-3d', input.requestId, input, () => run(db, input))
  },
}
