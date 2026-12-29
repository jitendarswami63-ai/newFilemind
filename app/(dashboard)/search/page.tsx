import React, { Suspense } from 'react'
import { Loader2 } from 'lucide-react'
import { getAuthenticatedUser } from '@/lib/supabase/server'
import { SearchClient } from '@/components/search/SearchClient'

export const dynamic = 'force-dynamic'

function SearchPageFallback() {
  return (
    <div className="space-y-8 w-full max-w-4xl mx-auto">
      <div className="flex flex-col items-center justify-center py-24 text-[#777064] gap-3 bg-[#FFFCF5] rounded-2xl border border-[#E5DED1] shadow-2xs">
        <Loader2 className="h-6 w-6 animate-spin text-[#9C7D47]" />
        <span className="text-sm font-medium text-[#292720]">Loading Search...</span>
      </div>
    </div>
  )
}

export default async function SearchPage({
  searchParams,
}: {
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const [user, resolvedSearchParams] = await Promise.all([
    getAuthenticatedUser(),
    searchParams ?? Promise.resolve({} as { [key: string]: string | string[] | undefined }),
  ])

  const initialQuery =
    typeof resolvedSearchParams?.q === 'string' ? resolvedSearchParams.q : ''

  return (
    <Suspense fallback={<SearchPageFallback />}>
      <SearchClient
        userId={user?.id || 'anonymous'}
        initialUrlQuery={initialQuery}
      />
    </Suspense>
  )
}
