import type { SupabaseClient } from '@supabase/supabase-js'
import { hasCatalogRefs, type Catalog, type PaymentMethod, type Product } from './variables'

/**
 * The account's catalog, for the paths that did not receive it with
 * `flow_context()`. Throws rather than returning a partial catalog.
 */
export async function loadCatalog(db: SupabaseClient, accountId: string): Promise<Catalog> {
  const [products, methods] = await Promise.all([
    db.from('products').select('*').eq('account_id', accountId),
    db.from('payment_methods').select('*').eq('account_id', accountId),
  ])
  const error = products.error ?? methods.error
  if (error) throw new Error(`loadCatalog failed: ${error.message}`)
  return {
    products: (products.data ?? []) as Product[],
    paymentMethods: (methods.data ?? []) as PaymentMethod[],
  }
}

/** For activation checks: only loads when a node uses the catalog. */
export async function validationCatalog(
  db: SupabaseClient,
  accountId: string,
  productId: string | null | undefined,
  nodes: unknown,
): Promise<{ catalog: Catalog; productId: string | null } | undefined> {
  if (!hasCatalogRefs(nodes)) return undefined
  return { catalog: await loadCatalog(db, accountId), productId: productId ?? null }
}

/** Load once, on first use. A failed load is retried on the next call. */
export function lazyCatalog(load: () => Promise<Catalog>): () => Promise<Catalog> {
  let pending: Promise<Catalog> | null = null
  return () => {
    pending ??= load().catch((err) => {
      pending = null
      throw err
    })
    return pending
  }
}
