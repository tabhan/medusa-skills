import path from 'node:path'
import { base, eventEnums, posix } from './_util.mjs'
import { flowsPass } from './_flows.mjs'
import { subscribersPass } from './subscribers.mjs'

export const NAME = 'events'
export const ORDER = 20
export const DEPENDS = ['workflows']

export async function* extract(ctx) {
  const { emits } = await flowsPass(ctx)
  const subs = await subscribersPass(ctx)
  const { enums, pkgRoot: utilsDir } = await eventEnums(ctx)
  const rows = new Map() // event -> info

  const get = (name) => {
    if (!rows.has(name)) rows.set(name, { name, const: null, enumLine: null, emitted_by: new Set(), subscribers: new Set(), src: null })
    return rows.get(name)
  }
  for (const [en, members] of Object.entries(enums)) {
    if (en.startsWith('__lines:')) continue
    for (const [k, ev] of Object.entries(members)) {
      const r = get(ev)
      r.const ??= `${en}.${k}`
      r.enumLine = enums[`__lines:${en}`]?.[k] ?? null // {file,line}
    }
  }
  const projEmit = new Map()
  for (const e of emits) {
    if (!e.event) continue
    const r = get(e.event)
    if (e.wf?.id) r.emitted_by.add(e.wf.id)
    if (e.origin === 'project' && !projEmit.has(e.event)) projEmit.set(e.event, e)
  }
  for (const s of subs) {
    for (const ev of s.events) if (typeof ev === 'string') get(ev).subscribers.add(posix(path.relative(ctx.root, s.abs)))
  }

  for (const r of [...rows.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    let rec
    if (r.enumLine) {
      rec = await base(ctx, { kind: 'event', id: r.name, abs: r.enumLine.file, line: r.enumLine.line, origin: 'core', pkg: '@medusajs/utils', pkgRoot: utilsDir, text: '' })
    } else {
      const pe = projEmit.get(r.name)
      const sub = subs.find((s) => s.events.includes(r.name))
      const at = pe ?? sub
      if (!at) continue
      rec = await base(ctx, { kind: 'event', id: r.name, abs: at.abs, line: at.line, origin: at.origin ?? 'project', pkg: at.pkg ?? null, pkgRoot: at.pkgRoot, text: '' })
    }
    rec.const = r.const
    rec.emitted_by = [...r.emitted_by].sort()
    rec.subscribers = [...r.subscribers].sort()
    rec.text = `event ${r.name}${r.const ? ` (${r.const})` : ''}` +
      `; emitted by ${rec.emitted_by.length ? rec.emitted_by.slice(0, 3).join(', ') + (rec.emitted_by.length > 3 ? ` +${rec.emitted_by.length - 3}` : '') : 'module/other'}` +
      (rec.subscribers.length ? `; ${rec.subscribers.length} subscriber(s)` : '')
    yield rec
  }
}
