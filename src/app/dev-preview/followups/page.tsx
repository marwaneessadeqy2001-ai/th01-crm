import { notFound } from 'next/navigation'

import { FollowupsPreview } from './preview'

// Mock-data preview of the follow-ups screen for visual checks. Never served in production.
export default async function FollowupsPreviewPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  if (process.env.NODE_ENV === 'production') notFound()
  const q = await searchParams
  return <FollowupsPreview tab={q.tab ?? 'overview'} rtl={q.dir === 'rtl'} empty={q.empty === '1'} />
}
