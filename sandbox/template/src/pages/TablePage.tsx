import { useCallback, useEffect, useState } from 'react'
import { Inbox, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { sql, type Entity, type Field, type IR } from '@/lib/lovbase'
import { cn } from '@/lib/utils'
import { Page, PageHeader } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

type Row = Record<string, unknown>

const EN = {
  pages: 'Pages',
  noTables: 'No tables yet',
  notFound: 'Table not found',
  count: (n: number) => (n === 1 ? '1 record' : `${n} records`),
  refresh: 'Refresh',
  create: 'New',
  createTitle: (name: string) => `New ${name}`,
  remove: 'Delete',
  emptyTitle: 'Nothing here yet',
  emptyHint: 'Records you add will show up here.',
  failed: 'Could not load the data',
  retry: 'Try again',
  yes: 'Yes',
  no: 'No',
  choose: 'Select…',
  cancel: 'Cancel',
  save: 'Save',
}

const ZH: typeof EN = {
  pages: '页面',
  noTables: '还没有数据表',
  notFound: '找不到这张表',
  count: (n) => `${n} 条记录`,
  refresh: '刷新',
  create: '新建',
  createTitle: (name) => `新建${name}`,
  remove: '删除',
  emptyTitle: '还没有内容',
  emptyHint: '新建的记录会显示在这里。',
  failed: '数据加载失败',
  retry: '重试',
  yes: '是',
  no: '否',
  choose: '请选择',
  cancel: '取消',
  save: '保存',
}

/** The starter speaks the language of the labels it shows: Chinese for Chinese ones, else English. */
export function starterText(ir: IR) {
  const labels = [ir.appName, ...ir.entities.map((e) => e.name)].join('')
  return /\p{Script=Han}/u.test(labels) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(labels) ? ZH : EN
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Rows of the table a link field points at, as id → the first field, which is what names a row. */
async function linkNames(field: Field, ir: IR): Promise<Record<string, string>> {
  const target = ir.entities.find((e) => e.id === field.linkTo)
  const name = target?.fields[0]?.dbName
  if (!target || !name) return {}
  const rows = await sql<{ id: string; name: unknown }>(
    `select id, ${name} as name from ${target.dbName} order by created_at desc limit 1000`,
  )
  return Object.fromEntries(rows.map((row) => [row.id, String(row.name ?? row.id)]))
}

// Generic CRUD page for one entity: list + create dialog + delete. Every entity gets this for free.
export function TablePage({ entity, ir }: { entity: Entity; ir: IR }) {
  const text = starterText(ir)
  const [rows, setRows] = useState<Row[] | null>(null)
  const [links, setLinks] = useState<Record<string, Record<string, string>>>({})
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const linkFields = entity.fields.filter((f) => f.type === 'link')
      const [found, names] = await Promise.all([
        sql(`select * from ${entity.dbName} order by created_at desc limit 200`),
        Promise.all(linkFields.map(async (f) => [f.id, await linkNames(f, ir)] as const)),
      ])
      setRows(found)
      setLinks(Object.fromEntries(names))
    } catch (e) {
      setError(errorText(e))
    }
  }, [entity, ir])

  useEffect(() => {
    void load()
  }, [load])

  async function remove(id: string) {
    try {
      await sql(`delete from ${entity.dbName} where id = $1`, [id])
      await load()
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <Page>
      <PageHeader title={entity.name} description={rows ? text.count(rows.length) : <Skeleton className="h-5 w-20" />}>
        <Button variant="ghost" size="icon" onClick={load} aria-label={text.refresh}>
          <RefreshCw />
        </Button>
        {!ir.readOnly && <CreateDialog entity={entity} ir={ir} links={links} onCreated={load} />}
      </PageHeader>

      {error && (
        <Card role="alert" className="flex-row items-center justify-between gap-4 px-4">
          <div className="min-w-0">
            <p className="font-medium">{text.failed}</p>
            <p className="text-muted-foreground">{error}</p>
          </div>
          <Button variant="outline" size="sm" onClick={load}>
            {text.retry}
          </Button>
        </Card>
      )}

      {!rows && !error && <Skeleton className="h-64 w-full rounded-xl" />}

      {rows?.length === 0 && (
        <Card>
          <Empty className="py-14">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox />
              </EmptyMedia>
              <EmptyTitle>{text.emptyTitle}</EmptyTitle>
              {!ir.readOnly && <EmptyDescription>{text.emptyHint}</EmptyDescription>}
            </EmptyHeader>
          </Empty>
        </Card>
      )}

      {rows && rows.length > 0 && (
        <Card className="gap-0 py-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                {entity.fields.map((f) => (
                  <TableHead key={f.id} className={cn(f.type === 'number' && 'text-right')}>
                    {f.name}
                  </TableHead>
                ))}
                {!ir.readOnly && <TableHead className="w-12" />}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={String(row.id)}>
                  {entity.fields.map((f, i) => (
                    <TableCell
                      key={f.id}
                      className={cn(
                        'max-w-72 truncate',
                        i === 0 && 'font-medium',
                        f.type === 'number' && 'text-right tabular-nums',
                      )}
                    >
                      <CellValue value={row[f.dbName]} field={f} names={links[f.id]} text={text} />
                    </TableCell>
                  ))}
                  {!ir.readOnly && (
                    <TableCell className="py-0 text-right">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => remove(String(row.id))}
                        aria-label={text.remove}
                      >
                        <Trash2 />
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </Page>
  )
}

/** Tells options apart without claiming to know which of them is good news. */
const DOTS = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5']

function CellValue({
  value,
  field,
  names,
  text,
}: {
  value: unknown
  field: Field
  names?: Record<string, string>
  text: typeof EN
}) {
  if (value == null || value === '') return <span className="text-muted-foreground">—</span>
  if (field.type === 'boolean') {
    return <Badge variant={value ? 'success' : 'secondary'}>{value ? text.yes : text.no}</Badge>
  }
  if (field.type === 'select') {
    const option = Math.max(0, field.options?.indexOf(String(value)) ?? 0)
    return (
      <Badge variant="secondary">
        <span aria-hidden className={cn('size-1.5 rounded-full', DOTS[option % DOTS.length])} />
        {String(value)}
      </Badge>
    )
  }
  if (field.type === 'date') {
    return <span className="text-muted-foreground tabular-nums">{new Date(String(value)).toLocaleDateString()}</span>
  }
  if (field.type === 'number') return <span>{Number(value).toLocaleString()}</span>
  if (field.type === 'link') return <span>{names?.[String(value)] ?? '—'}</span>
  return <span>{String(value)}</span>
}

function CreateDialog({
  entity,
  ir,
  links,
  onCreated,
}: {
  entity: Entity
  ir: IR
  links: Record<string, Record<string, string>>
  onCreated: () => void
}) {
  const text = starterText(ir)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit() {
    const fields = entity.fields.filter((f) => draft[f.id] != null && draft[f.id] !== '')
    if (!fields.length) return
    const columns = fields.map((f) => f.dbName).join(', ')
    const values = fields.map((_, i) => `$${i + 1}`).join(', ')
    const params = fields.map((f) => {
      if (f.type === 'number') return Number(draft[f.id])
      if (f.type === 'boolean') return draft[f.id] === 'true'
      return draft[f.id]
    })
    setBusy(true)
    setError('')
    try {
      await sql(`insert into ${entity.dbName} (${columns}) values (${values})`, params)
      setOpen(false)
      setDraft({})
      onCreated()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button />}>
        <Plus /> {text.create}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{text.createTitle(entity.name)}</DialogTitle>
        </DialogHeader>
        <div className="-mx-4 grid max-h-[60vh] gap-4 overflow-y-auto px-4 py-2">
          {entity.fields.map((f) => (
            <div key={f.id} className="grid gap-1.5">
              <Label htmlFor={f.id}>
                {f.name}
                {f.required && <span className="text-destructive"> *</span>}
              </Label>
              <FieldInput
                id={f.id}
                field={f}
                names={links[f.id]}
                text={text}
                value={draft[f.id] ?? ''}
                onChange={(v) => setDraft((d) => ({ ...d, [f.id]: v }))}
              />
            </div>
          ))}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            {text.cancel}
          </Button>
          <Button onClick={submit} disabled={busy}>
            {text.save}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function FieldInput({
  id,
  field,
  names,
  text,
  value,
  onChange,
}: {
  id: string
  field: Field
  names?: Record<string, string>
  text: typeof EN
  value: string
  onChange: (value: string) => void
}) {
  if (field.type === 'select' || field.type === 'boolean' || field.type === 'link') {
    // `items` is what lets the closed select show the label rather than the stored value.
    const items =
      field.type === 'boolean'
        ? [
            { value: 'true', label: text.yes },
            { value: 'false', label: text.no },
          ]
        : field.type === 'link'
          ? Object.entries(names ?? {}).map(([value, label]) => ({ value, label }))
          : (field.options ?? []).map((option) => ({ value: option, label: option }))
    return (
      <Select items={items} value={value || null} onValueChange={(v) => onChange(String(v ?? ''))}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={text.choose} />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }
  const type = field.type === 'number' ? 'number' : field.type === 'date' ? 'datetime-local' : 'text'
  return <Input id={id} type={type} value={value} onChange={(e) => onChange(e.target.value)} />
}
