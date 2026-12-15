#!/usr/bin/env node
/**
 * Move prices and payment texts typed into flow messages into the
 * catalog, and replace them with placeholders.
 *
 *   node scripts/convert-flows-to-catalog.mjs --env .env.local --config <file.json> \
 *        --backup <file-outside-the-repo.json> [--apply]
 *
 * Without --apply it only reports. Payment instructions are read from
 * the database and written back to it: they never appear in this file,
 * the config, or the output. Safe to run twice. It refuses any database
 * named in .env.production.backup.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'

const args = process.argv.slice(2)
const option = (name) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? undefined : args[i + 1]
}
const apply = args.includes('--apply')
const [envFile, configFile, backupFile] = ['env', 'config', 'backup'].map(option)
if (!envFile || !configFile || !backupFile) {
  console.error('usage: --env <file> --config <file> --backup <file> [--apply]')
  process.exit(2)
}
if (!path.relative(process.cwd(), path.resolve(backupFile)).startsWith('..') && !path.isAbsolute(path.relative(process.cwd(), path.resolve(backupFile)))) {
  console.error('the backup holds payment details: put it outside the repository')
  process.exit(2)
}

const readEnv = (file) =>
  Object.fromEntries(
    fs.readFileSync(file, 'utf8').split(/\r?\n/)
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^["']|["']$/g, '')]),
  )
const env = readEnv(envFile)
const url = env.NEXT_PUBLIC_SUPABASE_URL
if (fs.existsSync('.env.production.backup') && readEnv('.env.production.backup').NEXT_PUBLIC_SUPABASE_URL === url) {
  console.error('refusing to run against production')
  process.exit(2)
}
const db = createClient(url, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const must = ({ data, error }) => {
  if (error) throw new Error(error.message)
  return data
}

const TEXT_FIELDS = ['text', 'prompt_text', 'caption', 'header_text', 'footer_text']
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))

// ---- Read and plan everything first, so a conflict changes nothing ----
const plans = []
for (const item of config.products) {
  const found = must(await db.from('flows').select('*').eq('name', item.flow))
  if (found.length !== 1) throw new Error(`expected one flow named "${item.flow}", found ${found.length}`)
  const flow = found[0]
  const nodes = must(await db.from('flow_nodes').select('*').eq('flow_id', flow.id))
  plans.push({ item, flow, nodes })
}
const accounts = new Set(plans.map((p) => p.flow.account_id))
if (accounts.size !== 1) throw new Error('the flows belong to different workspaces')
const accountId = [...accounts][0]

const methods = new Map()
for (const { item, nodes } of plans) {
  for (const [nodeKey, code] of Object.entries(item.paymentNodes)) {
    const node = nodes.find((n) => n.node_key === nodeKey)
    if (!node) throw new Error(`${item.code}: no node ${nodeKey}`)
    const text = node.config.text
    if (text === `{{payment.${code}}}`) continue // already converted
    if (methods.has(code) && methods.get(code) !== text) {
      throw new Error(`"${code}" differs between flows: make it product-specific by hand`)
    }
    methods.set(code, text)
  }
}
const existing = must(await db.from('payment_methods').select('*').eq('account_id', accountId).is('product_id', null))
for (const [code, text] of methods) {
  const row = existing.find((m) => m.code === code)
  if (row && row.instructions !== text) throw new Error(`"${code}" already exists with different instructions`)
}

const changes = []
for (const { item, flow, nodes } of plans) {
  const amount = new RegExp(`(?<![\\d.,{])${String(item.price).replace('.', '\\.')}(?![\\d.,}])`, 'g')
  for (const node of nodes) {
    const next = { ...node.config }
    const code = item.paymentNodes[node.node_key]
    if (code) next.text = `{{payment.${code}}}`
    else {
      for (const field of TEXT_FIELDS) {
        if (typeof next[field] === 'string') next[field] = next[field].replace(amount, '{{product.price}}')
      }
    }
    // Which order stage sending this step records (preview, purchase intent).
    const stage = item.orderStages?.[node.node_key];
    if (stage) next.order_stage = stage;
    if (JSON.stringify(next) !== JSON.stringify(node.config)) {
      changes.push({ flow: flow.name, node_key: node.node_key, id: node.id, config: next })
    }
  }
}

console.log(`products: ${config.products.map((p) => `${p.code}=${p.price} ${config.currency}`).join(', ')}`)
console.log(`payment methods to add: ${[...methods.keys()].filter((c) => !existing.some((m) => m.code === c)).join(', ') || 'none'}`)
console.log(`messages to change: ${changes.map((c) => c.node_key).join(', ') || 'none'}`)
if (!apply) {
  console.log('dry run: nothing written (add --apply)')
  process.exit(0)
}

// ---- Apply ----
if (changes.length) {
  fs.writeFileSync(backupFile, JSON.stringify(plans.map(({ flow, nodes }) => ({ flow, nodes })), null, 1), { flag: 'wx' })
}

const products = must(await db.from('products').select('*').eq('account_id', accountId))
for (const { item, flow } of plans) {
  let product = products.find((p) => p.code === item.code)
  // An existing product keeps its current price: the catalog wins.
  product ??= must(
    await db.from('products')
      .insert({ account_id: accountId, code: item.code, name: item.name, price: item.price, currency: config.currency, kind: item.kind })
      .select('*').single(),
  )
  must(await db.from('flows').update({ product_id: product.id }).eq('id', flow.id).select('id'))
}
let position = 0
for (const [code, label] of Object.entries(config.paymentLabels)) {
  position += 1
  if (!methods.has(code) || existing.some((m) => m.code === code)) continue
  must(await db.from('payment_methods').insert({ account_id: accountId, code, label, position, instructions: methods.get(code) }).select('id'))
}
for (const change of changes) {
  must(await db.from('flow_nodes').update({ config: change.config }).eq('id', change.id).select('id'))
}
must(await db.from('accounts').update({ default_currency: config.currency }).eq('id', accountId).select('id'))
console.log('done')
