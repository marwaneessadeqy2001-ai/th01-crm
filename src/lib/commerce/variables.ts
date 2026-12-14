/**
 * The one resolver for `{{…}}` placeholders in bot messages, used by
 * flows and automations.
 *
 *   {{vars.x}}                 captured answer (missing → empty)
 *   {{message.text}}           triggering message (automations)
 *   {{product.price}}          the flow's product
 *   {{product.<code>.price}}   any product by code
 *   {{payment.<code>}}         payment instructions
 *
 * Product and payment placeholders fail closed: anything that cannot be
 * resolved throws, so a message is never sent with a blank price or
 * account number. Substitution is a single pass, so text typed by a
 * customer is never expanded.
 */

export interface Product {
  id: string
  account_id: string
  code: string
  name: string
  description: string | null
  price: number
  currency: string
  kind: 'ready_made' | 'personalized'
  delivery_mode: 'manual' | 'automatic'
  is_active: boolean
}

export interface PaymentMethod {
  id: string
  account_id: string
  /** Null: shared by every product. */
  product_id: string | null
  code: string
  label: string
  instructions: string
  position: number
  is_active: boolean
}

export interface Catalog {
  products: Product[]
  paymentMethods: PaymentMethod[]
}

/** The price quoted to a customer when their run started. */
export interface Quote {
  product_id: string
  price: number
  currency: string
}

export interface RenderContext {
  vars?: Record<string, unknown>
  messageText?: string
  catalog?: Catalog | null
  /** Product of the running flow. */
  productId?: string | null
  quote?: Quote | null
  /** What to do with a placeholder of an unknown kind. */
  unknown?: 'keep' | 'empty'
  /** Leave `vars` and `message` placeholders for later. */
  catalogOnly?: boolean
}

export class CatalogVariableError extends Error {
  constructor(readonly placeholder: string) {
    super(`unresolved catalog placeholder {{${placeholder}}}`)
    this.name = 'CatalogVariableError'
  }
}

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g
const CATALOG_REF = /\{\{\s*(product|payment)\b/

export function hasCatalogRefs(value: unknown): boolean {
  if (typeof value === 'string') return CATALOG_REF.test(value)
  if (Array.isArray(value)) return value.some(hasCatalogRefs)
  if (value && typeof value === 'object') return Object.values(value).some(hasCatalogRefs)
  return false
}

export function formatPrice(price: number): string {
  return Number.isInteger(price) ? String(price) : price.toFixed(2)
}

function productValue(parts: string[], ctx: RenderContext): string | null {
  const products = ctx.catalog?.products ?? []
  const [code, field] = parts.length === 2 ? parts : [null, parts[0]]
  const product = products.find((p) => (code ? p.code === code : p.id === ctx.productId))
  if (!product || !product.is_active) return null
  const quote = ctx.quote?.product_id === product.id ? ctx.quote : null
  switch (field) {
    case 'name':
      return product.name
    case 'code':
      return product.code
    case 'description':
      return product.description
    case 'currency':
      return quote?.currency ?? product.currency
    case 'price': {
      const price = Number(quote?.price ?? product.price)
      return Number.isFinite(price) ? formatPrice(price) : null
    }
    default:
      return null
  }
}

function paymentValue(code: string, ctx: RenderContext): string | null {
  const matches = (ctx.catalog?.paymentMethods ?? []).filter((m) => m.code === code)
  // A product's own method hides the shared one of the same code, even
  // when switched off: falling back could send the wrong account.
  const method =
    matches.find((m) => ctx.productId && m.product_id === ctx.productId) ??
    matches.find((m) => m.product_id === null)
  return method?.is_active ? method.instructions : null
}

export function renderTemplate(template: string, ctx: RenderContext): string {
  if (!template) return ''
  return template.replace(PLACEHOLDER, (match, ref: string) => {
    const [namespace, ...parts] = ref.split('.')
    if (namespace === 'product' || namespace === 'payment') {
      const value =
        namespace === 'payment'
          ? parts.length === 1
            ? paymentValue(parts[0], ctx)
            : null
          : parts.length === 1 || parts.length === 2
            ? productValue(parts, ctx)
            : null
      if (!value?.trim()) throw new CatalogVariableError(ref)
      return value
    }
    if (ctx.catalogOnly) return match
    if (namespace === 'vars' && parts.length === 1) return String(ctx.vars?.[parts[0]] ?? '')
    if (ref === 'message.text' && ctx.messageText !== undefined) return ctx.messageText
    return ctx.unknown === 'empty' ? '' : match
  })
}

/** `renderTemplate` over every string in a message payload. */
export function renderDeep<T>(value: T, ctx: RenderContext, skipKeys: ReadonlySet<string>): T {
  if (typeof value === 'string') return renderTemplate(value, ctx) as T
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, ctx, skipKeys)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, skipKeys.has(k) ? v : renderDeep(v, ctx, skipKeys)]),
    ) as T
  }
  return value
}

/** For length checks where the catalog is not at hand. */
export function maskCatalogRefs(template: string): string {
  return template.replace(PLACEHOLDER, (match, ref: string) =>
    /^(product|payment)\./.test(ref) ? '0' : match,
  )
}

/** Routing keys and references must reach Meta exactly as authored. */
export const UNRENDERED_KEYS: ReadonlySet<string> = new Set([
  'reply_id',
  'id',
  'next_node_key',
  'true_next',
  'false_next',
  'media_url',
  'var_key',
])
