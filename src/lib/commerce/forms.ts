/** Form checks for the catalog screens. The database enforces the same rules. */

export const CATALOG_CODE = /^[a-z0-9_]{1,40}$/

/** `"99"`, `"99.5"`, `"99,50"` → number; anything else → null. */
export function parsePrice(input: string): number | null {
  const text = input.trim().replace(',', '.')
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) return null
  return Number(text)
}

export function suggestCode(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
}

export const UNIQUE_VIOLATION = '23505'
export const FOREIGN_KEY_VIOLATION = '23503'
