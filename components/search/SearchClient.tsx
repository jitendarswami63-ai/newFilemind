'use client'

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import {
  Search,
  Loader2,
  FileText,
  ArrowRight,
  Sparkles,
  AlertCircle,
  FileSearch,
  Lock,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import type { SearchResultItem } from '@/types'
import { buildReaderEvidenceHref } from '@/lib/ai/evidence-resolver'
import { useUserPlan } from '@/lib/subscription/plan'
import { useUpgradeModal } from '@/components/subscription/UpgradeModalContext'
import {
  clearActiveSearch,
  commitSearchResults,
  consumePendingFreshSearch,
  getSearchStoreSnapshot,
  getServerSearchStoreSnapshot,
  normalizeSearchQueryKey,
  removeSearchEntry,
  resolveSearchEntry,
  subscribeSearchStore,
  updateSearchScroll,
} from '@/lib/search/search-session-store'

interface SearchClientProps {
  userId: string
  initialUrlQuery?: string
}

const SEARCH_DEBOUNCE_MS = 175
const KEYWORD_CACHE_REUSE_MS = 15_000

type SearchFetchMode = 'keyword' | 'semantic' | 'hybrid'

interface SearchApiResponse {
  results: SearchResultItem[]
  cached?: boolean
  mode?: SearchFetchMode
}

const inFlightSearches = new Map<string, Promise<SearchApiResponse>>()

class SearchRequestError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function fetchSearchResults(
  userId: string,
  trimmedQuery: string,
  mode: SearchFetchMode,
  signal?: AbortSignal
): Promise<SearchApiResponse> {
  const inflightKey = `${userId}:${mode}:${normalizeSearchQueryKey(trimmedQuery)}`
  const existing = inFlightSearches.get(inflightKey)
  if (existing) {
    return existing
  }

  const requestPromise = (async () => {
    const response = await fetch(
      `/api/search?q=${encodeURIComponent(trimmedQuery)}&mode=${mode}`,
      {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      }
    )
    if (!response.ok) {
      const data = await response.json().catch(() => ({}))
      throw new SearchRequestError(data.error || 'Search request failed', response.status)
    }
    const data = await response.json()
    return {
      results: (data.results || []) as SearchResultItem[],
      cached: Boolean(data.cached),
      mode: (data.mode || mode) as SearchFetchMode,
    }
  })().finally(() => {
    inFlightSearches.delete(inflightKey)
  })

  inFlightSearches.set(inflightKey, requestPromise)
  return requestPromise
}

function getWindowScrollY(): number {
  if (typeof window === 'undefined') return 0
  return window.scrollY || document.documentElement.scrollTop || 0
}

export function SearchClient({ userId, initialUrlQuery = '' }: SearchClientProps) {
  const { isPro, entitlements } = useUserPlan()
  const { openUpgradeModal } = useUpgradeModal()
  const searchParams = useSearchParams()

  const rawParamQuery = searchParams.get('q')
  const urlQuery = (rawParamQuery !== null ? rawParamQuery : initialUrlQuery).trim()

  const snapshot = useSyncExternalStore(
    subscribeSearchStore,
    () => getSearchStoreSnapshot(userId),
    getServerSearchStoreSnapshot
  )

  const restoredEntry = resolveSearchEntry(snapshot, urlQuery)
  const scopeKey = urlQuery || restoredEntry?.submittedQuery || '__empty__'

  const [draftEdit, setDraftEdit] = useState<{ scopeKey: string; value: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [refiningSemantic, setRefiningSemantic] = useState(false)
  const [error, setError] = useState<{ message: string; status?: number } | null>(null)
  const [activeLoadingQuery, setActiveLoadingQuery] = useState<string | null>(null)

  const inputRef = useRef<HTMLInputElement>(null)
  const isRestoringScrollRef = useRef(false)
  const lastKnownScrollYRef = useRef<number>(restoredEntry?.scrollY || 0)
  const lastRestoredSigRef = useRef<string | null>(null)
  const scrollPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeAbortRef = useRef<AbortController | null>(null)
  const searchGenerationRef = useRef(0)
  const freshKeywordPassRef = useRef<{ key: string; at: number } | null>(null)
  const autoTriggeredUrlQueryRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  const isSemanticLocked = !isPro && !entitlements?.hasByok

  const inputQuery =
    draftEdit && draftEdit.scopeKey === scopeKey
      ? draftEdit.value
      : (restoredEntry?.query ?? urlQuery)

  const activeSubmittedQuery =
    loading || refiningSemantic
      ? (activeLoadingQuery || restoredEntry?.submittedQuery || urlQuery)
      : (restoredEntry?.submittedQuery ?? '')

  const activeTargetKey = normalizeSearchQueryKey(activeLoadingQuery || urlQuery)
  const entryMatchesActive =
    Boolean(restoredEntry?.submittedQuery) &&
    (!activeTargetKey || normalizeSearchQueryKey(restoredEntry!.submittedQuery) === activeTargetKey)
  const currentEntryResults = entryMatchesActive ? (restoredEntry?.results ?? []) : []
  const displayedResults: SearchResultItem[] =
    (loading && currentEntryResults.length === 0) || error ? [] : currentEntryResults

  const hasSearched = loading || refiningSemantic ? true : Boolean(entryMatchesActive && restoredEntry?.searched)

  const activeSubmittedQueryRef = useRef(activeSubmittedQuery)
  useEffect(() => {
    activeSubmittedQueryRef.current = activeSubmittedQuery
  }, [activeSubmittedQuery])

  const loadingRef = useRef(loading)
  useEffect(() => {
    loadingRef.current = loading
  }, [loading])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
      activeAbortRef.current?.abort()
    }
  }, [])

  const syncBrowserHistoryQuery = useCallback(
    (trimmedQuery: string, mode: 'push' | 'replace' = 'push') => {
      if (typeof window === 'undefined') return
      const nextUrl = trimmedQuery
        ? `/search?q=${encodeURIComponent(trimmedQuery)}`
        : '/search'

      const currentParams = new URLSearchParams(window.location.search)
      const currentUrlQuery = (currentParams.get('q') || '').trim()

      if (currentUrlQuery === trimmedQuery) {
        return
      }

      if (mode === 'replace' || !currentUrlQuery || !trimmedQuery) {
        window.history.replaceState(null, '', nextUrl)
      } else {
        window.history.pushState(null, '', nextUrl)
      }
    },
    []
  )

  const runSearch = useCallback(
    async (
      rawQuery: string,
      options: { updateHistory?: boolean; historyMode?: 'push' | 'replace'; keywordOnly?: boolean } = {}
    ) => {
      const trimmed = rawQuery.trim()
      if (!trimmed) return

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      activeAbortRef.current?.abort()
      const controller = new AbortController()
      activeAbortRef.current = controller
      const gen = ++searchGenerationRef.current

      const normKey = normalizeSearchQueryKey(trimmed)
      const runKeywordOnly = Boolean(options.keywordOnly || isSemanticLocked)
      const hasWarmLiveKeyword =
        !runKeywordOnly &&
        freshKeywordPassRef.current?.key === normKey &&
        Date.now() - freshKeywordPassRef.current.at < KEYWORD_CACHE_REUSE_MS

      setError(null)
      setActiveLoadingQuery(trimmed)
      if (runKeywordOnly || !hasWarmLiveKeyword) {
        setLoading(true)
      }
      setRefiningSemantic(!runKeywordOnly)
      if (!options.keywordOnly) {
        setDraftEdit({ scopeKey, value: trimmed })
      }
      lastKnownScrollYRef.current = 0
      isRestoringScrollRef.current = false

      const historyMode = options.historyMode || 'push'

      if (runKeywordOnly) {
        try {
          const kwRes = await fetchSearchResults(userId, trimmed, 'keyword', controller.signal)
          if (!mountedRef.current || gen !== searchGenerationRef.current) return

          freshKeywordPassRef.current = { key: normKey, at: Date.now() }
          commitSearchResults(userId, {
            query: trimmed,
            results: kwRes.results,
          })
          if (!options.keywordOnly) {
            setDraftEdit(null)
          }
          setActiveLoadingQuery(null)
          if (options.updateHistory !== false) {
            syncBrowserHistoryQuery(trimmed, historyMode)
          }
        } catch (err: unknown) {
          if (controller.signal.aborted || !mountedRef.current || gen !== searchGenerationRef.current) return
          setError({
            message: err instanceof Error ? err.message : 'An error occurred during search',
            status: err instanceof SearchRequestError ? err.status : undefined,
          })
          setActiveLoadingQuery(null)
          removeSearchEntry(userId, trimmed)
        } finally {
          if (mountedRef.current && gen === searchGenerationRef.current) {
            setLoading(false)
            setRefiningSemantic(false)
          }
        }
        return
      }

      // Progressive hybrid retrieval: Phase 1 (PostgreSQL keyword/FTS) renders immediately;
      // Phase 2 (vector + RRF fusion) enhances results seamlessly without hiding Phase 1 results.
      let phase2Settled = false

      const phase1Promise = hasWarmLiveKeyword
        ? Promise.resolve(null)
        : fetchSearchResults(userId, trimmed, 'keyword', controller.signal)
            .then((kwRes) => {
              if (!mountedRef.current || gen !== searchGenerationRef.current || phase2Settled) {
                return
              }
              freshKeywordPassRef.current = { key: normKey, at: Date.now() }
              if (kwRes.results.length > 0) {
                commitSearchResults(userId, {
                  query: trimmed,
                  results: kwRes.results,
                })
                setLoading(false)
                if (options.updateHistory !== false) {
                  syncBrowserHistoryQuery(trimmed, historyMode)
                }
              }
            })
            .catch(() => {
              // Phase 2 owns final error reporting if hybrid search also fails
            })

      const phase2Promise = fetchSearchResults(userId, trimmed, 'semantic', controller.signal)
        .then((hybridRes) => {
          phase2Settled = true
          if (!mountedRef.current || gen !== searchGenerationRef.current) return

          commitSearchResults(userId, {
            query: trimmed,
            results: hybridRes.results,
          })
          setDraftEdit(null)
          setActiveLoadingQuery(null)
          if (options.updateHistory !== false) {
            syncBrowserHistoryQuery(trimmed, historyMode)
          }
        })
        .catch((err: unknown) => {
          phase2Settled = true
          if (controller.signal.aborted || !mountedRef.current || gen !== searchGenerationRef.current) return
          setError({
            message: err instanceof Error ? err.message : 'An error occurred during search',
            status: err instanceof SearchRequestError ? err.status : undefined,
          })
          setActiveLoadingQuery(null)
          removeSearchEntry(userId, trimmed)
        })

      await Promise.allSettled([phase1Promise, phase2Promise])
      if (mountedRef.current && gen === searchGenerationRef.current) {
        setLoading(false)
        setRefiningSemantic(false)
      }
    },
    [userId, scopeKey, isSemanticLocked, syncBrowserHistoryQuery]
  )

  const handleInputChange = (nextValue: string) => {
    setDraftEdit({ scopeKey, value: nextValue })
    setError(null)

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }

    const trimmed = nextValue.trim()
    if (trimmed.length < 2) {
      return
    }

    if (normalizeSearchQueryKey(trimmed) === normalizeSearchQueryKey(activeSubmittedQueryRef.current)) {
      return
    }

    // Debounced keyword-only live retrieval (never triggers embeddings per keystroke)
    debounceTimerRef.current = setTimeout(() => {
      autoTriggeredUrlQueryRef.current = trimmed
      void runSearch(trimmed, {
        updateHistory: true,
        historyMode: 'replace',
        keywordOnly: true,
      })
    }, SEARCH_DEBOUNCE_MS)
  }

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    const trimmed = inputQuery.trim()
    if (!trimmed) return
    autoTriggeredUrlQueryRef.current = trimmed
    await runSearch(trimmed, { updateHistory: true, historyMode: 'push', keywordOnly: false })
  }

  const handleClearSearch = () => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    activeAbortRef.current?.abort()
    searchGenerationRef.current++
    freshKeywordPassRef.current = null
    if (scrollPersistTimerRef.current) {
      clearTimeout(scrollPersistTimerRef.current)
      scrollPersistTimerRef.current = null
    }
    lastKnownScrollYRef.current = 0
    isRestoringScrollRef.current = false
    lastRestoredSigRef.current = null
    autoTriggeredUrlQueryRef.current = null
    setError(null)
    setLoading(false)
    setRefiningSemantic(false)
    setActiveLoadingQuery(null)
    setDraftEdit(null)
    clearActiveSearch(userId)
    syncBrowserHistoryQuery('', 'replace')
    inputRef.current?.focus({ preventScroll: true })
  }

  // Auto-run search only when landing via ?q=... without a cached session entry
  // or when explicitly triggered via WorkspaceSearchBar.
  useEffect(() => {
    if (!urlQuery) {
      autoTriggeredUrlQueryRef.current = null
      return
    }

    const isFreshFromBar = consumePendingFreshSearch(urlQuery)
    if (!isFreshFromBar && restoredEntry) {
      return
    }

    if (autoTriggeredUrlQueryRef.current === urlQuery) {
      return
    }
    autoTriggeredUrlQueryRef.current = urlQuery

    const triggerTimer = setTimeout(() => {
      void runSearch(urlQuery, { updateHistory: false })
    }, 0)

    return () => clearTimeout(triggerTimer)
  }, [urlQuery, restoredEntry, runSearch])

  // Focus input cleanly ONLY when visiting a blank search screen without restored results.
  useEffect(() => {
    if (!loading && !restoredEntry?.searched && !urlQuery) {
      inputRef.current?.focus({ preventScroll: true })
    }
  }, [loading, restoredEntry?.searched, urlQuery])

  // Flush the exact current scroll position immediately before navigating away.
  const flushScrollNow = useCallback(() => {
    if (isRestoringScrollRef.current || loadingRef.current) return
    const key = activeSubmittedQueryRef.current
    if (!key) return
    const currentY =
      typeof window !== 'undefined' && window.location.pathname === '/search'
        ? getWindowScrollY()
        : lastKnownScrollYRef.current
    lastKnownScrollYRef.current = currentY
    updateSearchScroll(userId, key, currentY)
  }, [userId])

  // Track passive user scrolling while on /search, plus unmount / pagehide persistence.
  useEffect(() => {
    const handleScroll = () => {
      if (isRestoringScrollRef.current || loadingRef.current) return
      if (typeof window === 'undefined' || window.location.pathname !== '/search') return

      const currentY = getWindowScrollY()
      lastKnownScrollYRef.current = currentY

      if (scrollPersistTimerRef.current) {
        clearTimeout(scrollPersistTimerRef.current)
      }
      scrollPersistTimerRef.current = setTimeout(() => {
        const key = activeSubmittedQueryRef.current
        if (key) {
          updateSearchScroll(userId, key, lastKnownScrollYRef.current)
        }
      }, 100)
    }

    const handlePageHide = () => {
      const key = activeSubmittedQueryRef.current
      if (key && !loadingRef.current) {
        updateSearchScroll(userId, key, lastKnownScrollYRef.current)
      }
    }

    window.addEventListener('scroll', handleScroll, { passive: true })
    window.addEventListener('pagehide', handlePageHide)

    return () => {
      window.removeEventListener('scroll', handleScroll)
      window.removeEventListener('pagehide', handlePageHide)
      if (scrollPersistTimerRef.current) {
        clearTimeout(scrollPersistTimerRef.current)
        scrollPersistTimerRef.current = null
      }
      const key = activeSubmittedQueryRef.current
      if (key && !loadingRef.current) {
        updateSearchScroll(userId, key, lastKnownScrollYRef.current)
      }
    }
  }, [userId])

  // Restore exact scroll position when returning to previously loaded results.
  useEffect(() => {
    if (loading || !restoredEntry?.searched) return

    const restoreSig = `${userId}:${normalizeSearchQueryKey(restoredEntry.submittedQuery)}:${restoredEntry.updatedAt}`
    if (lastRestoredSigRef.current === restoreSig) return
    lastRestoredSigRef.current = restoreSig

    const targetY = Math.max(0, Math.round(restoredEntry.scrollY || 0))
    lastKnownScrollYRef.current = targetY
    if (targetY <= 0) return

    isRestoringScrollRef.current = true
    let cancelledByUser = false
    let raf1 = 0
    let raf2 = 0
    let settleTimer: ReturnType<typeof setTimeout> | null = null

    let cleanupUserListeners = () => {}

    const cancelAutoScroll = () => {
      cancelledByUser = true
      isRestoringScrollRef.current = false
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
      if (settleTimer) clearTimeout(settleTimer)
      cleanupUserListeners()
    }

    const onKeyScrollIntent = (e: KeyboardEvent) => {
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'PageDown' ||
        e.key === 'PageUp' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === ' '
      ) {
        cancelAutoScroll()
      }
    }

    cleanupUserListeners = () => {
      window.removeEventListener('wheel', cancelAutoScroll)
      window.removeEventListener('touchstart', cancelAutoScroll)
      window.removeEventListener('keydown', onKeyScrollIntent)
    }

    window.addEventListener('wheel', cancelAutoScroll, { passive: true })
    window.addEventListener('touchstart', cancelAutoScroll, { passive: true })
    window.addEventListener('keydown', onKeyScrollIntent, { passive: true })

    const applyScroll = () => {
      if (cancelledByUser) return
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
      const clamped = maxScroll > 0 ? Math.min(targetY, maxScroll) : targetY
      window.scrollTo({ top: clamped, behavior: 'auto' })
    }

    applyScroll()
    raf1 = requestAnimationFrame(() => {
      applyScroll()
      raf2 = requestAnimationFrame(() => {
        applyScroll()
      })
    })

    settleTimer = setTimeout(() => {
      applyScroll()
      isRestoringScrollRef.current = false
      lastKnownScrollYRef.current = getWindowScrollY() || targetY
      cleanupUserListeners()
    }, 120)

    return () => {
      cleanupUserListeners()
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
      if (settleTimer) clearTimeout(settleTimer)
      isRestoringScrollRef.current = false
    }
  }, [userId, loading, restoredEntry])

  const effectiveAskQuery = (inputQuery.trim() || activeSubmittedQuery).trim()

  return (
    <div className="space-y-8 w-full max-w-4xl mx-auto">
      <div className="border-b border-[#E5DED1] pb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#FAF5EC] border border-[#E5DED1] text-[11px] font-semibold text-[#9C7D47] mb-3 tracking-wider uppercase">
            {isSemanticLocked ? (
              <>
                <Lock className="h-3 w-3 text-[#9C7D47]" />
                <span>Exact Keyword Search (Semantic Vector Search Locked - Pro)</span>
              </>
            ) : (
              <>
                <Sparkles className="h-3 w-3 text-[#9C7D47]" />
                <span>Neural + Lexical RRF Engine</span>
              </>
            )}
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[#292720] flex items-center gap-3">
            <div className="h-11 w-11 rounded-xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center text-[#9C7D47] shadow-2xs">
              <Search className="h-5 w-5" />
            </div>
            <span>Hybrid Document Search</span>
          </h1>
          <p className="text-xs sm:text-sm text-[#777064] mt-1.5">
            Instant semantic and exact keyword retrieval across all your indexed documents.
          </p>
        </div>

        <Link
          href={effectiveAskQuery ? `/ask?q=${encodeURIComponent(effectiveAskQuery)}` : '/ask'}
          onClick={flushScrollNow}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#FFFCF5] hover:bg-[#FAF5EC] border border-[#E5DED1] text-xs font-semibold text-[#292720] hover:text-[#9C7D47] hover:border-[#C5A878] transition-all cursor-pointer w-fit shadow-2xs"
        >
          <Sparkles className="h-4 w-4 text-[#9C7D47]" />
          <span>Ask AI with Evidence →</span>
        </Link>
      </div>

      {isSemanticLocked && (
        <div className="p-4 rounded-2xl bg-[#FFFCF5] border border-[#D4AF37]/50 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center text-[#9C7D47] flex-shrink-0">
              <Lock className="h-4 w-4" />
            </div>
            <div>
              <span className="font-bold text-[#292720] block">Semantic AI Vector Search Locked</span>
              <span className="text-[#777064]">
                Searching by exact keywords. Upgrade to Pro to search concepts, deep meanings, and extracted pages with vector embeddings.
              </span>
            </div>
          </div>
          <button
            onClick={() => openUpgradeModal({ targetTier: 'pro', featureName: 'Hybrid Semantic Search' })}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold text-[#FFFCF5] bg-[#9C7D47] hover:bg-[#856837] shadow-xs cursor-pointer flex-shrink-0"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#F6E27A]" />
            <span>Unlock Pro (₹249)</span>
          </button>
        </div>
      )}

      <form onSubmit={handleSearch} className="relative flex flex-col sm:flex-row items-stretch gap-3">
        <div className="relative flex-1 group">
          <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none text-[#777064] group-focus-within:text-[#9C7D47] transition-colors">
            <Search className="h-5 w-5" />
          </div>
          <input
            ref={inputRef}
            type="text"
            value={inputQuery}
            onChange={(e) => handleInputChange(e.target.value)}
            placeholder="Search by topic, semantics, or exact code (e.g. invoice, total amount, contractual terms)..."
            className="w-full h-14 bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl pl-12 pr-10 text-sm text-[#292720] placeholder-[#777064]/70 focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
          />
          {(inputQuery || restoredEntry?.searched) && !loading && (
            <button
              type="button"
              onClick={handleClearSearch}
              aria-label="Clear search"
              title="Clear search"
              className="absolute inset-y-0 right-2.5 my-auto h-8 w-8 rounded-lg flex items-center justify-center text-[#777064] hover:text-[#292720] hover:bg-[#FAF5EC] transition-colors cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <Button
          type="submit"
          disabled={loading || !inputQuery.trim()}
          className="h-14 px-7 text-sm font-semibold flex items-center justify-center gap-2.5 rounded-2xl bg-[#9C7D47] hover:bg-[#856837] text-[#FFFCF5] shadow-xs border border-[#856837] transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {loading ? <Loader2 className="h-4 w-4 animate-spin text-[#FFFCF5]" /> : <Search className="h-4 w-4" />}
          <span>Search Vault</span>
        </Button>
      </form>

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-2xl bg-[#FDF2F2] border border-[#F8D7DA] text-[#B91C1C] text-sm">
          <div className="flex items-center gap-3">
            <AlertCircle className="h-5 w-5 flex-shrink-0" />
            <span className="font-semibold">{error.message}</span>
          </div>
          {error.status === 401 && (
            <Link
              href={`/login?next=${encodeURIComponent(inputQuery.trim() ? `/search?q=${encodeURIComponent(inputQuery.trim())}` : '/search')}`}
              className="px-3.5 py-1.5 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] text-white text-xs font-semibold transition-colors"
            >
              Sign in again
            </Link>
          )}
        </div>
      )}

      <div className="space-y-4">
        {loading && displayedResults.length === 0 && (
          <div className="flex flex-col items-center justify-center py-20 text-[#777064] gap-3.5 bg-[#FFFCF5] rounded-2xl border border-[#E5DED1] shadow-2xs">
            <div className="h-12 w-12 rounded-xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center text-[#9C7D47]">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
            <p className="text-sm font-semibold text-[#292720]">Searching indexed documents...</p>
            <span className="text-xs text-[#777064]">Running instant keyword retrieval &amp; semantic matching</span>
          </div>
        )}

        {!loading && !refiningSemantic && hasSearched && displayedResults.length === 0 && !error && (
          <div className="flex flex-col items-center justify-center py-16 px-6 bg-[#FFFCF5] rounded-2xl border border-dashed border-[#DDD5C7] text-center relative overflow-hidden shadow-2xs">
            <div className="h-16 w-16 rounded-2xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center text-[#9C7D47] mb-4 shadow-2xs">
              <FileSearch className="h-8 w-8 text-[#9C7D47]" />
            </div>
            <h3 className="text-base sm:text-lg font-bold text-[#292720]">No matching results found</h3>
            <p className="text-xs sm:text-sm text-[#777064] max-w-md mt-1.5 leading-relaxed">
              Try adjusting your query, searching for broader terms or specific identifiers, or verify that your uploaded documents have finished indexing.
            </p>
          </div>
        )}

        {displayedResults.length > 0 && !error && (
          <div className="space-y-4">
            <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 shadow-2xs">
              <div className="flex items-center gap-2.5">
                <Sparkles className="h-5 w-5 text-[#9C7D47] flex-shrink-0" />
                <span className="text-xs text-[#292720]">
                  Want an AI-synthesized answer with verified citations for &ldquo;<strong>{activeSubmittedQuery || inputQuery}</strong>&rdquo;?
                </span>
              </div>
              <Link
                href={`/ask?q=${encodeURIComponent(activeSubmittedQuery || inputQuery.trim())}`}
                onClick={flushScrollNow}
                className="px-4 py-2 rounded-xl bg-[#9C7D47] hover:bg-[#856837] text-[#FFFCF5] text-xs font-semibold flex items-center gap-1.5 transition-all w-fit shadow-xs border border-[#856837]"
              >
                <span>Synthesize with Ask AI</span>
                <ArrowRight className="h-3.5 w-3.5 text-[#FFFCF5]" />
              </Link>
            </div>

            <div className="flex items-center justify-between text-xs text-[#777064] px-1">
              <span className="font-medium text-[#777064]">
                Found <strong className="text-[#292720] font-bold">{displayedResults.length}</strong> matching {displayedResults.length === 1 ? 'passage' : 'passages'}
              </span>
              {refiningSemantic ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold text-[#9C7D47] bg-[#FAF5EC] border border-[#E5DED1]">
                  <Loader2 className="h-3 w-3 animate-spin text-[#9C7D47]" />
                  Enhancing with semantic AI matches...
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold text-[#9C7D47] bg-[#FAF5EC] border border-[#E5DED1]">
                  <Sparkles className="h-3 w-3 text-[#9C7D47]" />
                  Hybrid Keyword &amp; Semantic Match
                </span>
              )}
            </div>

            <div className="space-y-3.5">
              {displayedResults.map((result, idx) => {
                const rawScore = Number(result.score) || 0
                let relevancePct: number
                if (rawScore >= 0.8) {
                  relevancePct = Math.min(99, Math.round(rawScore * 100))
                } else if (rawScore >= 0.065) {
                  relevancePct = Math.min(97, Math.round(86 + ((rawScore - 0.065) / 0.025) * 11))
                } else if (rawScore >= 0.028) {
                  relevancePct = Math.min(85, Math.round(70 + ((rawScore - 0.028) / 0.037) * 15))
                } else {
                  relevancePct = Math.max(45, Math.min(68, Math.round(45 + (rawScore / 0.028) * 23)))
                }
                const relevanceLabel =
                  relevancePct >= 85 ? 'Strong Match' : relevancePct >= 70 ? 'Good Match' : 'Relevant Match'
                const hasOtherPages = result.matching_pages && result.matching_pages.length > 1
                const otherPages = hasOtherPages
                  ? result.matching_pages!.filter((p) => p !== result.page_start)
                  : []

                const pageLabel =
                  result.page_start === result.page_end
                    ? `Page ${result.page_start}`
                    : `Pages ${result.page_start}–${result.page_end}`
                const matchMode = result.match_mode || 'keyword'
                const readerHref = buildReaderEvidenceHref({
                  documentId: result.document_id,
                  page: result.original_page_number ?? result.page_start,
                  mode: matchMode,
                  query: activeSubmittedQuery || inputQuery.trim(),
                  chunkId: result.chunk_id,
                  offset: result.start_char_offset,
                  anchor: result.excerpt,
                })

                return (
                  <Link
                    key={result.chunk_id}
                    href={readerHref}
                    onClick={flushScrollNow}
                    className="block group"
                  >
                    <div className="p-5 rounded-2xl border border-[#E5DED1] bg-[#FFFCF5] hover:bg-[#FAF5EC] hover:border-[#C5A878] hover:shadow-sm transition-all duration-150 shadow-2xs relative overflow-hidden">
                      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="h-9 w-9 rounded-xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center text-[#9C7D47] flex-shrink-0">
                            <FileText className="h-4 w-4" />
                          </div>
                          <span className="text-sm sm:text-base font-bold text-[#292720] truncate group-hover:text-[#9C7D47] transition-colors">
                            {result.filename}
                          </span>
                          {result.doc_category && (
                            <span className="text-[10px] font-semibold bg-[#FAF5EC] text-[#9C7D47] px-2.5 py-0.5 rounded-full border border-[#E5DED1] flex-shrink-0">
                              {result.doc_category}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0">
                          <span
                            className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                              matchMode === 'semantic'
                                ? 'bg-amber-50 text-amber-800 border-amber-200'
                                : 'bg-yellow-50 text-yellow-800 border-yellow-300'
                            }`}
                          >
                            {matchMode === 'semantic'
                              ? 'Semantic Passage'
                              : matchMode === 'hybrid'
                                ? 'Hybrid Match'
                                : 'Exact Keyword'}
                          </span>
                          <span className="text-xs font-semibold text-[#9C7D47] bg-[#FAF5EC] border border-[#E5DED1] px-2.5 py-1 rounded-full">
                            {pageLabel}
                          </span>
                          {otherPages.length > 0 && (
                            <span
                              className="text-[10px] font-medium text-[#777064] bg-[#F8F4EA] border border-[#E5DED1] px-2 py-0.5 rounded-full"
                              title={`Also matches on page(s): ${otherPages.join(', ')}`}
                            >
                              +{otherPages.length} {otherPages.length === 1 ? 'page' : 'pages'}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="p-4 rounded-xl bg-[#F8F4EA] border border-[#E5DED1]">
                        <p className="text-xs sm:text-[13px] text-[#292720] line-clamp-3 leading-relaxed font-mono">
                          {result.snippet}
                        </p>
                      </div>

                      <div className="mt-3.5 flex items-center justify-between text-xs text-[#777064]">
                        <span className="inline-flex items-center gap-2 text-[11px]">
                          <span className="font-semibold text-[#292720] bg-[#FAF5EC] border border-[#E5DED1] px-2 py-0.5 rounded-full">
                            {relevancePct}% {relevanceLabel}
                          </span>
                          <span className="text-[#777064]">Rank #{idx + 1}</span>
                        </span>
                        <span className="flex items-center gap-1.5 text-xs text-[#9C7D47] font-semibold group-hover:translate-x-0.5 transition-transform">
                          <span>Open in Reader</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </span>
                      </div>
                    </div>
                  </Link>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
