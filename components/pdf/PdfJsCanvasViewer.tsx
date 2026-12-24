'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as PdfjsTypes from 'pdfjs-dist'
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Info,
  Loader2,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
  Search as SearchIcon,
  FileText,
} from 'lucide-react'
import type { EvidenceHighlightTarget, HighlightMode } from '@/lib/ai/source-location'
import {
  buildBBoxHighlightRects,
  computeDomHighlightRectsForPage,
  type ComputedHighlightRect,
} from '@/lib/pdf/text-layer-highlighter'

export interface EvidenceQueryParams {
  mode?: HighlightMode
  q?: string
  chunkId?: string
  citId?: string
  convId?: string
  msgId?: string
  offset?: number
  anchor?: string
}

interface PdfJsCanvasViewerProps {
  documentId: string
  pdfUrl: string
  initialPage?: number
  evidenceParams?: EvidenceQueryParams
  isFullscreen?: boolean
}

interface PageProps {
  pdfDoc: PdfjsTypes.PDFDocumentProxy
  pageNumber: number
  scale: number
  defaultWidth: number
  defaultHeight: number
  shouldRender: boolean
  activeTarget: EvidenceHighlightTarget | null
  activeMatchIndex: number
  pulseGeneration: number
  registerContainer: (pageNumber: number, el: HTMLDivElement | null) => void
  onMatchCountReported: (pageNumber: number, count: number, firstRectTopPct: number | null, hasRects: boolean) => void
  onPageDimensionsKnown: (pageNumber: number, w: number, h: number) => void
}

function getHighlightTargetForPage(
  target: EvidenceHighlightTarget | null,
  pageNumber: number
): {
  queryOrExcerpt: string
  terms: string[]
  mode: HighlightMode
  preferredOffset: number | null
  bboxes: NonNullable<EvidenceHighlightTarget['bboxes']>
  isPrimaryPage: boolean
} | null {
  if (!target) return null

  if (target.pageNumber === pageNumber) {
    return {
      queryOrExcerpt:
        target.mode === 'keyword' || target.mode === 'hybrid'
          ? target.terms.join(' ') || target.excerpt
          : target.excerpt,
      terms: target.terms,
      mode: target.mode,
      preferredOffset: target.startCharOffset ?? null,
      bboxes: target.bboxes ?? [],
      isPrimaryPage: true,
    }
  }

  const matchingSpan = (target.sourceLocations ?? []).find((s) => s.page_number === pageNumber)
  if (matchingSpan) {
    return {
      queryOrExcerpt: matchingSpan.exact_text || target.excerpt,
      terms: target.terms,
      mode: target.mode,
      preferredOffset: matchingSpan.start_char_offset,
      bboxes: matchingSpan.bboxes ?? (target.bboxes ?? []).filter((b) => b.page_number === pageNumber),
      isPrimaryPage: false,
    }
  }

  return null
}

const PdfPageCanvas = React.memo(function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  scale,
  defaultWidth,
  defaultHeight,
  shouldRender,
  activeTarget,
  activeMatchIndex,
  pulseGeneration,
  registerContainer,
  onMatchCountReported,
  onPageDimensionsKnown,
}: PageProps) {
  const pageWrapperRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const textLayerRef = useRef<HTMLDivElement | null>(null)
  const [renderedVersion, setRenderedVersion] = useState(0)
  const [pageDims, setPageDims] = useState<{ w: number; h: number }>({
    w: defaultWidth,
    h: defaultHeight,
  })
  const [rects, setRects] = useState<ComputedHighlightRect[]>([])

  const setWrapperRefs = useCallback(
    (el: HTMLDivElement | null) => {
      pageWrapperRef.current = el
      registerContainer(pageNumber, el)
    },
    [pageNumber, registerContainer]
  )

  const pageTargetSpec = useMemo(
    () => getHighlightTargetForPage(activeTarget, pageNumber),
    [activeTarget, pageNumber]
  )

  // Render PDF canvas + selectable TextLayer when page is inside active window
  useEffect(() => {
    if (!shouldRender) {
      return
    }

    let cancelled = false
    let renderTask: PdfjsTypes.RenderTask | null = null
    let textLayerInstance: PdfjsTypes.TextLayer | null = null
    let loadedPage: PdfjsTypes.PDFPageProxy | null = null

    async function drawPage() {
      try {
        const pdfjs = await import('pdfjs-dist')
        const page = await pdfDoc.getPage(pageNumber)
        loadedPage = page
        if (cancelled) return

        const baseVp = page.getViewport({ scale: 1.0 })
        onPageDimensionsKnown(pageNumber, baseVp.width, baseVp.height)
        setPageDims({ w: baseVp.width, h: baseVp.height })

        const vp = page.getViewport({ scale })
        const canvas = canvasRef.current
        const textLayerEl = textLayerRef.current
        if (!canvas || !textLayerEl || cancelled) return

        const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
        canvas.width = Math.max(1, Math.floor(vp.width * dpr))
        canvas.height = Math.max(1, Math.floor(vp.height * dpr))
        canvas.style.width = `${vp.width}px`
        canvas.style.height = `${vp.height}px`

        const ctx = canvas.getContext('2d')
        if (!ctx || cancelled) return

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport: vp,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        })
        await renderTask.promise
        if (cancelled) return

        textLayerEl.innerHTML = ''
        textLayerEl.style.setProperty('--total-scale-factor', String(scale))
        const textContent = await page.getTextContent()
        if (cancelled) return

        textLayerInstance = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: textLayerEl,
          viewport: vp,
        })
        await textLayerInstance.render()
        if (cancelled) return

        setRenderedVersion((v) => v + 1)
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'RenderingCancelledException') {
          return
        }
      }
    }

    drawPage()

    return () => {
      cancelled = true
      try {
        renderTask?.cancel()
      } catch {}
      try {
        textLayerInstance?.cancel()
      } catch {}
      try {
        loadedPage?.cleanup()
      } catch {}
    }
  }, [pdfDoc, pageNumber, scale, shouldRender, onPageDimensionsKnown])

  // Compute exact overlay rectangles whenever textLayer renders or active evidence target changes
  useEffect(() => {
    const rafId = requestAnimationFrame(() => {
      if (!pageTargetSpec) {
        setRects([])
        return
      }

      const pageEl = pageWrapperRef.current
      const textEl = textLayerRef.current
      if (!pageEl || !shouldRender || !textEl) {
        if (pageTargetSpec.bboxes.length > 0 && pageTargetSpec.isPrimaryPage) {
          const boxRects = buildBBoxHighlightRects({
            bboxes: pageTargetSpec.bboxes,
            pageNumber,
            mode: pageTargetSpec.mode,
            activeSource: true,
          })
          setRects(boxRects)
          onMatchCountReported(
            pageNumber,
            boxRects.length > 0 ? 1 : 0,
            boxRects[0]?.topPct ?? null,
            boxRects.length > 0
          )
        }
        return
      }

      const domResult = computeDomHighlightRectsForPage({
        textLayerContainer: textEl,
        pageContainer: pageEl,
        pageNumber,
        mode: pageTargetSpec.mode,
        queryOrExcerpt: pageTargetSpec.queryOrExcerpt,
        terms: pageTargetSpec.terms,
        preferredCharOffset: pageTargetSpec.preferredOffset,
        activeMatchIndex,
        activeSource: true,
      })

      if (domResult.rects.length > 0) {
        setRects(domResult.rects)
        const firstActive =
          domResult.rects.find((r) => r.isActive) ?? domResult.rects[0]
        onMatchCountReported(
          pageNumber,
          domResult.matchCount,
          firstActive ? firstActive.topPct : null,
          true
        )
        return
      }

      // Fall back strictly to authentic stored OCR / extracted bounding boxes if available
      if (pageTargetSpec.bboxes.length > 0) {
        const bboxRects = buildBBoxHighlightRects({
          bboxes: pageTargetSpec.bboxes,
          pageNumber,
          mode: pageTargetSpec.mode,
          activeSource: true,
        })
        setRects(bboxRects)
        onMatchCountReported(
          pageNumber,
          bboxRects.length > 0 ? 1 : 0,
          bboxRects[0]?.topPct ?? null,
          bboxRects.length > 0
        )
        return
      }

      setRects([])
      if (pageTargetSpec.isPrimaryPage) {
        onMatchCountReported(pageNumber, 0, null, false)
      }
    })

    return () => cancelAnimationFrame(rafId)
  }, [
    pageTargetSpec,
    pageNumber,
    shouldRender,
    renderedVersion,
    activeMatchIndex,
    pulseGeneration,
    onMatchCountReported,
  ])

  const widthPx = Math.max(200, Math.round(pageDims.w * scale))
  const heightPx = Math.max(260, Math.round(pageDims.h * scale))

  return (
    <div
      ref={setWrapperRefs}
      data-page-number={pageNumber}
      style={{ width: `${widthPx}px`, height: `${heightPx}px` }}
      className="relative mx-auto bg-white shadow-sm border border-[#E5DED1] rounded-sm overflow-hidden select-text flex-shrink-0"
    >
      {shouldRender ? (
        <>
          <canvas
            ref={canvasRef}
            className="block w-full h-full pointer-events-none select-none"
          />

          {/* Temporary viewer-only overlay highlights; never modifies original PDF */}
          {rects.length > 0 && (
            <div
              className="absolute inset-0 pointer-events-none z-[1]"
              aria-hidden="true"
            >
              {rects.map((r) => {
                const isSemantic = r.kind === 'semantic'
                const colorClass = r.isActive
                  ? isSemantic
                    ? 'bg-amber-300/45 border-2 border-amber-600/80 evidence-highlight-active-pulse'
                    : 'bg-amber-400/50 border-2 border-amber-600/85 evidence-highlight-active-pulse'
                  : isSemantic
                    ? 'bg-yellow-200/35 border border-yellow-500/45'
                    : 'bg-yellow-300/40 border border-yellow-500/50'

                return (
                  <div
                    key={`${r.id}_${pulseGeneration}`}
                    data-evidence-highlight={r.isActive ? 'active' : 'match'}
                    style={{
                      left: `${r.leftPct}%`,
                      top: `${r.topPct}%`,
                      width: `${r.widthPct}%`,
                      height: `${r.heightPct}%`,
                      mixBlendMode: 'multiply',
                    }}
                    className={`absolute rounded-[3px] transition-colors duration-200 ${colorClass}`}
                  />
                )
              })}
            </div>
          )}

          <div
            ref={textLayerRef}
            className="pdfjs-text-layer textLayer"
          />
        </>
      ) : (
        <div className="w-full h-full flex items-center justify-center bg-[#FFFCF5] text-xs text-[#9A9385]">
          Page {pageNumber}
        </div>
      )}

      <div className="absolute bottom-2 right-2.5 px-2 py-0.5 rounded-md bg-[#FFFCF5]/90 border border-[#E5DED1] text-[10px] font-mono text-[#777064] pointer-events-none z-[3]">
        Page {pageNumber}
      </div>
    </div>
  )
})

export function PdfJsCanvasViewer({
  documentId,
  pdfUrl,
  initialPage = 1,
  evidenceParams,
  isFullscreen = false,
}: PdfJsCanvasViewerProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const pageRefsMap = useRef<Map<number, HTMLDivElement>>(new Map())
  const [pdfDoc, setPdfDoc] = useState<PdfjsTypes.PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState<number>(0)
  const [defaultPageDims, setDefaultPageDims] = useState<{ w: number; h: number }>({
    w: 612,
    h: 792,
  })
  const [docLoadError, setDocLoadError] = useState<string | null>(null)
  const [docLoading, setDocLoading] = useState<boolean>(true)
  const [scale, setScale] = useState<number>(1.25)
  const [currentPage, setCurrentPage] = useState<number>(initialPage)
  const [pageInput, setPageInput] = useState<string>(String(initialPage))
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([initialPage]))

  const [evidenceTargets, setEvidenceTargets] = useState<EvidenceHighlightTarget[]>([])
  const [activeTargetIndex, setActiveTargetIndex] = useState<number>(0)
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0)
  const [pageMatchCount, setPageMatchCount] = useState<number>(0)
  const [exactHighlightMissing, setExactHighlightMissing] = useState<boolean>(false)
  const [highlightsCleared, setHighlightsCleared] = useState<boolean>(false)
  const [pulseGeneration, setPulseGeneration] = useState<number>(1)
  const [evidenceLoading, setEvidenceLoading] = useState<boolean>(false)
  const lastAutoScrolledKeyRef = useRef<string>('')

  const hasEvidenceRequest = Boolean(
    evidenceParams &&
      (evidenceParams.q ||
        evidenceParams.chunkId ||
        evidenceParams.citId ||
        evidenceParams.convId ||
        evidenceParams.anchor ||
        evidenceParams.mode)
  )

  // Fit default zoom sensibly on container mount
  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el) return
    const width = el.clientWidth
    if (width > 0) {
      const targetScale = Math.max(0.75, Math.min(1.4, (width - 64) / defaultPageDims.w))
      setScale(Number(targetScale.toFixed(2)))
    }
  }, [defaultPageDims.w])

  // Load PDF document via pdfjs-dist worker
  useEffect(() => {
    let cancelled = false
    let loadingTask: PdfjsTypes.PDFDocumentLoadingTask | null = null
    let loadedDocument: PdfjsTypes.PDFDocumentProxy | null = null

    async function loadPdf() {
      setDocLoading(true)
      setDocLoadError(null)
      try {
        const pdfjs = await import('pdfjs-dist')
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'

        loadingTask = pdfjs.getDocument({
          url: pdfUrl,
          withCredentials: true,
          disableRange: false,
          disableStream: false,
        })
        const doc = await loadingTask.promise
        if (cancelled) {
          await doc.cleanup().catch(() => {})
          return
        }
        loadedDocument = doc
        setPdfDoc(doc)
        setNumPages(doc.numPages)

        const safeInitial = Math.max(1, Math.min(doc.numPages, initialPage || 1))
        setCurrentPage(safeInitial)
        setPageInput(String(safeInitial))

        try {
          const firstPage = await doc.getPage(safeInitial)
          const vp = firstPage.getViewport({ scale: 1.0 })
          if (!cancelled && vp.width > 0 && vp.height > 0) {
            setDefaultPageDims({ w: vp.width, h: vp.height })
          }
          firstPage.cleanup()
        } catch {}

        setDocLoading(false)
      } catch (err: unknown) {
        if (!cancelled) {
          setDocLoadError(
            err instanceof Error ? err.message : 'Unable to render PDF document'
          )
          setDocLoading(false)
        }
      }
    }

    loadPdf()

    return () => {
      cancelled = true
      loadingTask?.destroy().catch(() => {})
      loadedDocument?.cleanup().catch(() => {})
    }
  }, [pdfUrl, initialPage])

  // Fetch authenticated server-side evidence targets whenever citation / search params change
  useEffect(() => {
    if (!hasEvidenceRequest || !evidenceParams) {
      queueMicrotask(() => {
        setEvidenceTargets([])
        setActiveTargetIndex(0)
        setActiveMatchIndex(0)
        setExactHighlightMissing(false)
      })
      return
    }

    let cancelled = false
    const qs = new URLSearchParams()
    qs.set('page', String(initialPage || 1))
    if (evidenceParams.mode) qs.set('mode', evidenceParams.mode)
    if (evidenceParams.q) qs.set('q', evidenceParams.q)
    if (evidenceParams.chunkId) qs.set('chunkId', evidenceParams.chunkId)
    if (evidenceParams.citId) qs.set('citId', evidenceParams.citId)
    if (evidenceParams.convId) qs.set('convId', evidenceParams.convId)
    if (evidenceParams.msgId) qs.set('msgId', evidenceParams.msgId)
    if (typeof evidenceParams.offset === 'number') qs.set('offset', String(evidenceParams.offset))
    if (evidenceParams.anchor) qs.set('anchor', evidenceParams.anchor)

    queueMicrotask(() => {
      if (!cancelled) {
        setEvidenceLoading(true)
        setHighlightsCleared(false)
        setActiveMatchIndex(0)
        setPageMatchCount(0)
        setExactHighlightMissing(false)
        lastAutoScrolledKeyRef.current = ''
      }
    })

    fetch(`/api/documents/${documentId}/evidence?${qs.toString()}`, {
      credentials: 'include',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return
        if (data && Array.isArray(data.targets)) {
          setEvidenceTargets(data.targets)
          const idx = typeof data.activeTargetIndex === 'number' ? data.activeTargetIndex : 0
          setActiveTargetIndex(Math.max(0, Math.min(data.targets.length - 1, idx)))
          const chosen = data.targets[idx] as EvidenceHighlightTarget | undefined
          if (chosen && !chosen.mappingAvailable) {
            setExactHighlightMissing(true)
          }
          if (chosen?.pageNumber) {
            setCurrentPage(chosen.pageNumber)
            setPageInput(String(chosen.pageNumber))
          }
        }
        setEvidenceLoading(false)
      })
      .catch(() => {
        if (!cancelled) setEvidenceLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [
    documentId,
    initialPage,
    hasEvidenceRequest,
    evidenceParams,
  ])

  const activeTarget = useMemo(() => {
    if (highlightsCleared || evidenceTargets.length === 0) return null
    return evidenceTargets[activeTargetIndex] ?? null
  }, [highlightsCleared, evidenceTargets, activeTargetIndex])

  const scrollToPage = useCallback(
    (pageNum: number, topWithinPagePct: number | null = null) => {
      const container = scrollContainerRef.current
      const pageEl = pageRefsMap.current.get(pageNum)
      if (!container || !pageEl) return

      const containerRect = container.getBoundingClientRect()
      const pageRect = pageEl.getBoundingClientRect()
      const offsetWithinPage =
        topWithinPagePct !== null
          ? (topWithinPagePct / 100) * pageRect.height - container.clientHeight * 0.28
          : -16

      const targetScrollTop =
        container.scrollTop + (pageRect.top - containerRect.top) + offsetWithinPage

      container.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior: 'smooth',
      })
    },
    []
  )

  // Initial scroll to initialPage or activeTarget page when PDF loads
  useEffect(() => {
    if (!pdfDoc || numPages === 0) return
    const targetPage = activeTarget?.pageNumber ?? initialPage ?? 1
    const safePage = Math.max(1, Math.min(numPages, targetPage))
    const timer = setTimeout(() => {
      scrollToPage(safePage, null)
    }, 80)
    return () => clearTimeout(timer)
  }, [pdfDoc, numPages, initialPage, activeTarget?.id, activeTarget?.pageNumber, scrollToPage])

  // Track visible pages for windowed rendering + live current page readout
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container || numPages === 0) return

    const observer = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          const next = new Set(prev)
          for (const entry of entries) {
            const pAttr = (entry.target as HTMLElement).dataset.pageNumber
            const pNum = pAttr ? parseInt(pAttr, 10) : NaN
            if (!isNaN(pNum)) {
              if (entry.isIntersecting) {
                next.add(pNum)
              } else {
                next.delete(pNum)
              }
            }
          }
          return next
        })

        const intersecting = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)

        if (intersecting.length > 0) {
          const topPage = parseInt(
            (intersecting[0].target as HTMLElement).dataset.pageNumber || '1',
            10
          )
          if (!isNaN(topPage) && topPage >= 1) {
            setCurrentPage(topPage)
            setPageInput(String(topPage))
          }
        }
      },
      {
        root: container,
        rootMargin: '420px 0px',
        threshold: [0.05, 0.35, 0.65],
      }
    )

    pageRefsMap.current.forEach((el) => observer.observe(el))
    return () => observer.disconnect()
  }, [numPages])

  const registerContainer = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    if (el) {
      pageRefsMap.current.set(pageNum, el)
    } else {
      pageRefsMap.current.delete(pageNum)
    }
  }, [])

  const onPageDimensionsKnown = useCallback(() => {}, [])

  const onMatchCountReported = useCallback(
    (pageNum: number, count: number, firstRectTopPct: number | null, hasRects: boolean) => {
      if (!activeTarget || activeTarget.pageNumber !== pageNum) return

      setPageMatchCount(count)
      setExactHighlightMissing(!hasRects)

      const scrollKey = `${activeTarget.id}_${activeTargetIndex}_${activeMatchIndex}_${pulseGeneration}`
      if (hasRects && firstRectTopPct !== null && lastAutoScrolledKeyRef.current !== scrollKey) {
        lastAutoScrolledKeyRef.current = scrollKey
        scrollToPage(pageNum, firstRectTopPct)
      }
    },
    [activeTarget, activeTargetIndex, activeMatchIndex, pulseGeneration, scrollToPage]
  )

  const handlePageSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const parsed = parseInt(pageInput, 10)
    if (!isNaN(parsed) && parsed >= 1 && parsed <= numPages) {
      setCurrentPage(parsed)
      scrollToPage(parsed, null)
    } else {
      setPageInput(String(currentPage))
    }
  }

  const navigateSource = (delta: number) => {
    if (evidenceTargets.length === 0) return
    const nextIdx =
      (activeTargetIndex + delta + evidenceTargets.length) % evidenceTargets.length
    setHighlightsCleared(false)
    setActiveTargetIndex(nextIdx)
    setActiveMatchIndex(0)
    setPulseGeneration((g) => g + 1)
    const nextTarget = evidenceTargets[nextIdx]
    if (nextTarget) {
      setCurrentPage(nextTarget.pageNumber)
      setPageInput(String(nextTarget.pageNumber))
      scrollToPage(nextTarget.pageNumber, null)
    }
  }

  const navigateMatch = (delta: number) => {
    if (pageMatchCount <= 0) return
    const nextMatch = (activeMatchIndex + delta + pageMatchCount) % pageMatchCount
    setActiveMatchIndex(nextMatch)
    setPulseGeneration((g) => g + 1)
  }

  const pagesToKeepRendered = useMemo(() => {
    const keep = new Set<number>()
    for (const p of visiblePages) {
      for (let d = -2; d <= 2; d++) {
        const cand = p + d
        if (cand >= 1 && cand <= numPages) keep.add(cand)
      }
    }
    for (let d = -1; d <= 1; d++) {
      const cand = currentPage + d
      if (cand >= 1 && cand <= numPages) keep.add(cand)
    }
    if (activeTarget) {
      keep.add(activeTarget.pageNumber)
      for (const sp of activeTarget.sourceLocations ?? []) {
        keep.add(sp.page_number)
      }
    }
    return keep
  }, [visiblePages, currentPage, numPages, activeTarget])

  const modeBadge = activeTarget
    ? activeTarget.mode === 'semantic'
      ? {
          label: 'Semantic Evidence',
          Icon: Sparkles,
          classes: 'bg-amber-50 text-amber-800 border-amber-200',
        }
      : activeTarget.mode === 'keyword'
        ? {
            label: 'Keyword Match',
            Icon: SearchIcon,
            classes: 'bg-yellow-50 text-yellow-800 border-yellow-300',
          }
        : activeTarget.mode === 'hybrid'
          ? {
              label: 'Hybrid Match',
              Icon: SearchIcon,
              classes: 'bg-yellow-50 text-amber-800 border-amber-300',
            }
          : {
              label: 'AI Citation',
              Icon: FileText,
              classes: 'bg-[#FAF5EC] text-[#9C7D47] border-[#E5DED1]',
            }
    : null

  return (
    <div className="flex flex-col w-full h-full bg-[#F3EFE5]">
      {/* Reader Controls Toolbar */}
      <div className="px-4 py-2 bg-[#FAF5EC] border-b border-[#E5DED1] flex flex-wrap items-center justify-between gap-2.5 text-xs select-none">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={currentPage <= 1 || numPages === 0}
            onClick={() => {
              const prev = Math.max(1, currentPage - 1)
              setCurrentPage(prev)
              setPageInput(String(prev))
              scrollToPage(prev, null)
            }}
            className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] text-[#292720] hover:bg-[#F3EFE5] disabled:opacity-40 cursor-pointer"
            title="Previous page"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>

          <form onSubmit={handlePageSubmit} className="flex items-center gap-1.5">
            <span className="text-[#777064]">Page</span>
            <input
              type="text"
              inputMode="numeric"
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              aria-label="Original PDF Page Number"
              className="w-12 h-7 px-1.5 text-center font-mono text-xs bg-[#FFFCF5] border border-[#E5DED1] rounded-lg text-[#292720] focus:outline-none focus:border-[#9C7D47]"
            />
            <span className="text-[#777064] font-mono">
              / {numPages || '—'}
            </span>
          </form>

          <button
            type="button"
            disabled={numPages === 0 || currentPage >= numPages}
            onClick={() => {
              const next = Math.min(numPages, currentPage + 1)
              setCurrentPage(next)
              setPageInput(String(next))
              scrollToPage(next, null)
            }}
            className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] text-[#292720] hover:bg-[#F3EFE5] disabled:opacity-40 cursor-pointer"
            title="Next page"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Evidence Navigation Bar */}
        {activeTarget && modeBadge && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${modeBadge.classes}`}
            >
              <modeBadge.Icon className="h-3 w-3" />
              <span>{modeBadge.label}</span>
              <span className="text-[#777064] font-normal">· Page {activeTarget.pageNumber}</span>
            </span>

            {evidenceTargets.length > 1 && (
              <div className="flex items-center gap-1 bg-[#FFFCF5] border border-[#E5DED1] rounded-lg px-1.5 py-0.5">
                <button
                  type="button"
                  onClick={() => navigateSource(-1)}
                  className="px-1.5 py-0.5 rounded hover:bg-[#FAF5EC] text-[#292720] font-medium cursor-pointer"
                  title="Previous source"
                >
                  Prev Source
                </button>
                <span className="text-[11px] font-mono text-[#777064] px-1">
                  {activeTargetIndex + 1}/{evidenceTargets.length}
                </span>
                <button
                  type="button"
                  onClick={() => navigateSource(1)}
                  className="px-1.5 py-0.5 rounded hover:bg-[#FAF5EC] text-[#292720] font-medium cursor-pointer"
                  title="Next source"
                >
                  Next Source
                </button>
              </div>
            )}

            {(activeTarget.mode === 'keyword' || activeTarget.mode === 'hybrid') &&
              pageMatchCount > 1 && (
                <div className="flex items-center gap-1 bg-[#FFFCF5] border border-[#E5DED1] rounded-lg px-1.5 py-0.5">
                  <button
                    type="button"
                    onClick={() => navigateMatch(-1)}
                    className="p-0.5 rounded hover:bg-[#FAF5EC] text-[#292720] cursor-pointer"
                    title="Previous match on page"
                  >
                    <ChevronLeft className="h-3 w-3" />
                  </button>
                  <span className="text-[11px] font-mono text-[#777064]">
                    Match {activeMatchIndex + 1}/{pageMatchCount}
                  </span>
                  <button
                    type="button"
                    onClick={() => navigateMatch(1)}
                    className="p-0.5 rounded hover:bg-[#FAF5EC] text-[#292720] cursor-pointer"
                    title="Next match on page"
                  >
                    <ChevronRight className="h-3 w-3" />
                  </button>
                </div>
              )}

            <button
              type="button"
              onClick={() => {
                setPulseGeneration((g) => g + 1)
                scrollToPage(activeTarget.pageNumber, null)
              }}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] hover:bg-[#F3EFE5] text-[#292720] font-medium cursor-pointer"
              title="Scroll to evidence highlight"
            >
              <Crosshair className="h-3 w-3 text-[#9C7D47]" />
              <span>Locate</span>
            </button>

            <button
              type="button"
              onClick={() => setHighlightsCleared(true)}
              className="p-1 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] hover:bg-[#F3EFE5] text-[#777064] hover:text-[#292720] cursor-pointer"
              title="Clear temporary evidence highlights"
              aria-label="Clear highlights"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Zoom Controls */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.6, Number((s - 0.15).toFixed(2))))}
            className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] text-[#292720] hover:bg-[#F3EFE5] cursor-pointer"
            title="Zoom out"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="font-mono text-[11px] text-[#777064] w-11 text-center">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.6, Number((s + 0.15).toFixed(2))))}
            className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] text-[#292720] hover:bg-[#F3EFE5] cursor-pointer"
            title="Zoom in"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Multiple citation quick-pills strip when multiple citations/passages exist */}
      {activeTarget && evidenceTargets.length > 1 && (
        <div className="px-4 py-1.5 bg-[#FFFCF5] border-b border-[#E5DED1] flex items-center gap-1.5 overflow-x-auto text-[11px]">
          <span className="text-[#777064] font-medium shrink-0 mr-1">Cited Sources:</span>
          {evidenceTargets.map((tgt, idx) => {
            const isCurr = idx === activeTargetIndex
            return (
              <button
                key={tgt.id}
                type="button"
                onClick={() => {
                  setHighlightsCleared(false)
                  setActiveTargetIndex(idx)
                  setActiveMatchIndex(0)
                  setPulseGeneration((g) => g + 1)
                  setCurrentPage(tgt.pageNumber)
                  setPageInput(String(tgt.pageNumber))
                  scrollToPage(tgt.pageNumber, null)
                }}
                className={`px-2.5 py-0.5 rounded-full border shrink-0 font-medium transition-colors cursor-pointer ${
                  isCurr
                    ? 'bg-[#9C7D47] text-[#FFFCF5] border-[#9C7D47]'
                    : 'bg-[#FAF5EC] text-[#292720] border-[#E5DED1] hover:border-[#C5A878]'
                }`}
              >
                {tgt.label}
              </button>
            )
          })}
        </div>
      )}

      {/* Honest fallback banner when exact text/box geometry is unavailable */}
      {activeTarget && exactHighlightMissing && (
        <div className="px-4 py-2.5 bg-[#FEF8EC] border-b border-[#FDE68A] flex items-start gap-2.5 text-xs text-[#92400E]">
          <Info className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
          <div className="space-y-1 min-w-0">
            <p className="font-medium">
              Exact highlight coordinates unavailable on Page {activeTarget.pageNumber} — showing original page and grounded source excerpt:
            </p>
            {activeTarget.excerpt && (
              <p className="text-[11px] font-mono bg-[#FFFCF5] border border-[#FDE68A] rounded-lg px-2.5 py-1.5 text-[#292720] leading-relaxed">
                &ldquo;{activeTarget.excerpt}&rdquo;
              </p>
            )}
          </div>
        </div>
      )}

      {/* PDF Canvas Scroll Viewport */}
      <div
        ref={scrollContainerRef}
        className={`w-full ${
          isFullscreen ? 'flex-1 h-[calc(100vh-140px)]' : 'h-[75vh] md:h-[82vh]'
        } overflow-y-auto overflow-x-auto bg-[#EDE7D9] py-6 px-3 sm:px-6 space-y-5 relative`}
      >
        {(docLoading || evidenceLoading) && !pdfDoc && (
          <div className="flex flex-col items-center justify-center h-full min-h-[360px] text-[#777064] gap-2">
            <Loader2 className="h-6 w-6 animate-spin text-[#9C7D47]" />
            <span className="text-xs font-medium">Rendering precision PDF workspace...</span>
          </div>
        )}

        {docLoadError && (
          <div className="max-w-lg mx-auto my-12 p-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] text-center space-y-2">
            <p className="text-sm font-semibold text-[#B91C1C]">Could not load PDF in interactive reader</p>
            <p className="text-xs text-[#777064]">{docLoadError}</p>
          </div>
        )}

        {pdfDoc &&
          Array.from({ length: numPages }, (_, i) => i + 1).map((pageNumber) => (
            <PdfPageCanvas
              key={pageNumber}
              pdfDoc={pdfDoc}
              pageNumber={pageNumber}
              scale={scale}
              defaultWidth={defaultPageDims.w}
              defaultHeight={defaultPageDims.h}
              shouldRender={pagesToKeepRendered.has(pageNumber)}
              activeTarget={activeTarget}
              activeMatchIndex={activeMatchIndex}
              pulseGeneration={pulseGeneration}
              registerContainer={registerContainer}
              onMatchCountReported={onMatchCountReported}
              onPageDimensionsKnown={onPageDimensionsKnown}
            />
          ))}
      </div>
    </div>
  )
}
