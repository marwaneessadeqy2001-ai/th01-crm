/**
 * Reusable Meta media ids for documents held in our private buckets.
 *
 * Meta stores an uploaded file for 30 days and lets it be sent by id, so a
 * file is uploaded once per business number instead of being fetched from our
 * storage on every send. The bytes are uploaded exactly as stored.
 *
 * The cache is in memory: after a restart the first send uploads again.
 */

import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getT } from '@/lib/i18n/translate'
import { accountOwnsMedia, MediaAccessError } from '@/lib/storage/media-access'
import type { MediaObjectRef } from '@/lib/storage/media-ref'

const t = getT('LibErrors')

/** Meta keeps uploads 30 days; refresh with a margin. */
export const MEDIA_ID_TTL_MS = 25 * 24 * 60 * 60 * 1000
/** Meta's document limit. */
export const META_DOCUMENT_MAX_BYTES = 100 * 1024 * 1024

export type UploadToMeta = (file: Blob) => Promise<string>

export interface ResolvedMediaId {
  id: string
  /** True when an earlier upload was reused (it may have gone stale at Meta). */
  reused: boolean
  /** Drop this id, e.g. after Meta rejected it. */
  forget(): void
}

// On globalThis so that every route bundle in the server shares one cache.
const shared = globalThis as typeof globalThis & {
  __metaMedia?: {
    cache: Map<string, { id: string; expiresAt: number }>
    uploading: Map<string, Promise<string>>
  }
}
const { cache, uploading } = (shared.__metaMedia ??= { cache: new Map(), uploading: new Map() })

/** Forget every cached id: the next send of each file uploads it again. */
export function clearMetaMediaCache(): void {
  cache.clear()
}

export async function resolveMetaMediaId(args: {
  ref: MediaObjectRef
  phoneNumberId: string
  accountId: string
  upload: UploadToMeta
}): Promise<ResolvedMediaId> {
  const { ref, phoneNumberId, accountId, upload } = args
  // Checked on every send: a cached id must not outlive the ownership rule.
  if (!(await accountOwnsMedia(ref.owner, accountId))) {
    throw new MediaAccessError(t('media.foreignObject'))
  }
  const bucket = supabaseAdmin().storage.from(ref.bucket)
  const info = await bucket.info(ref.path)
  if (info.error || !info.data) throw new MediaAccessError(t('media.signFailed'))
  const meta = info.data as { etag?: string; lastModified?: string; size?: number }
  // The version is part of the key, so a replaced file is uploaded again.
  const version = meta.etag ?? meta.lastModified ?? String(meta.size ?? '')
  const key = `${phoneNumberId}|${ref.bucket}/${ref.path}|${version}`
  const forget = () => {
    cache.delete(key)
  }

  const hit = cache.get(key)
  if (hit && hit.expiresAt > Date.now()) return { id: hit.id, reused: true, forget }

  // Concurrent sends of the same file share one upload.
  let pending = uploading.get(key)
  if (!pending) {
    pending = (async () => {
      const { data, error } = await bucket.download(ref.path)
      if (error || !data) throw new MediaAccessError(t('media.signFailed'))
      if (data.size > META_DOCUMENT_MAX_BYTES) {
        throw new Error(`Document is ${data.size} bytes; WhatsApp allows ${META_DOCUMENT_MAX_BYTES}.`)
      }
      const id = await upload(data)
      cache.set(key, { id, expiresAt: Date.now() + MEDIA_ID_TTL_MS })
      return id
    })().finally(() => uploading.delete(key))
    uploading.set(key, pending)
  }
  return { id: await pending, reused: false, forget }
}
