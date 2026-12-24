import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { getServiceRoleClient, hasActiveBiometricLease } from '@/lib/auth/webauthn'
import { checkRestrictedDocumentAccess } from '@/lib/sharing/share-service'
import { extractSearchTerms, type HighlightMode } from '@/lib/ai/source-location'
import {
  resolveEvidenceTargetsFromRecords,
  type EvidenceChunkRecord,
  type EvidencePageRecord,
  type StoredVerifiedCitation,
} from '@/lib/ai/evidence-resolver'

export const dynamic = 'force-dynamic'

function parsePositiveInt(raw: string | null): number | null {
  if (!raw) return null
  const num = parseInt(raw, 10)
  return Number.isFinite(num) && num >= 1 ? num : null
}

function parseNonNegativeInt(raw: string | null): number | null {
  if (!raw) return null
  const num = parseInt(raw, 10)
  return Number.isFinite(num) && num >= 0 ? num : null
}

function normalizeMode(raw: string | null): HighlightMode {
  if (raw === 'keyword' || raw === 'semantic' || raw === 'hybrid' || raw === 'citation') {
    return raw
  }
  return 'citation'
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: documentId } = await params
    const supabase = await createClient()

    // 1. Re-verify authenticated vault access (AAL1/AAL2) on every citation navigation
    const auth = await verifyVaultAccess(supabase)
    if (!auth.authorized || !auth.user) {
      return NextResponse.json(
        { error: auth.error, code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
        { status: auth.status }
      )
    }
    const user = auth.user
    const admin = getServiceRoleClient()

    // 2. Verify document ownership or active restricted share (never trust URL params alone)
    let { data: doc, error: docErr } = await admin
      .from('documents')
      .select('id, user_id, filename, page_count, is_locked')
      .eq('id', documentId)
      .eq('user_id', user.id)
      .maybeSingle()

    if (docErr && (docErr.code === '42703' || docErr.message?.includes('is_locked'))) {
      const legacyDoc = await admin
        .from('documents')
        .select('id, user_id, filename, page_count')
        .eq('id', documentId)
        .eq('user_id', user.id)
        .maybeSingle()
      doc = legacyDoc.data ? { ...legacyDoc.data, is_locked: false } : null
      docErr = legacyDoc.error
    }

    if (docErr || !doc) {
      const restricted = await checkRestrictedDocumentAccess(documentId, user.id, user.email)
      if (!restricted.authorized) {
        return NextResponse.json({ error: 'Document not found or access denied' }, { status: 404 })
      }
      const { data: sharedDoc } = await admin
        .from('documents')
        .select('id, user_id, filename, page_count, is_locked')
        .eq('id', documentId)
        .maybeSingle()
      if (!sharedDoc) {
        return NextResponse.json({ error: 'Document not found' }, { status: 404 })
      }
      doc = sharedDoc
    }

    // 3. Enforce biometric lease on locked documents
    if (doc.is_locked) {
      const leaseActive = await hasActiveBiometricLease(user.id, documentId)
      if (!leaseActive) {
        return NextResponse.json(
          {
            error: 'Biometric authorization required to access evidence for this locked document.',
            code: 'BIOMETRIC_REQUIRED',
            is_locked: true,
          },
          { status: 403 }
        )
      }
    }

    const { searchParams } = new URL(request.url)
    const mode = normalizeMode(searchParams.get('mode'))
    const requestedPage = parsePositiveInt(searchParams.get('page')) ?? 1
    const query = (searchParams.get('q') || '').trim().slice(0, 200)
    const chunkId = (searchParams.get('chunkId') || '').trim().slice(0, 120) || null
    const citId = (searchParams.get('citId') || '').trim().slice(0, 64) || null
    const convId = (searchParams.get('convId') || '').trim().slice(0, 64) || null
    const msgId = (searchParams.get('msgId') || '').trim().slice(0, 64) || null
    const offset = parseNonNegativeInt(searchParams.get('offset'))
    const anchor = (searchParams.get('anchor') || '').trim().slice(0, 140) || null

    // 4. Fetch authoritative chunk strictly scoped by document_id (prevents IDOR across users)
    let chunkRecord: EvidenceChunkRecord | null = null
    const isUuidChunkId =
      Boolean(chunkId) &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(chunkId!)

    if (isUuidChunkId) {
      const { data: chunkRow, error: chunkErr } = await admin
        .from('document_chunks')
        .select(
          'id, document_id, chunk_index, page_start, page_end, content, original_page_number, original_page_index, start_char_offset, end_char_offset, block_id, source_locations, bounding_boxes, extraction_method'
        )
        .eq('id', chunkId!)
        .eq('document_id', documentId)
        .maybeSingle()

      if (chunkRow) {
        chunkRecord = chunkRow as EvidenceChunkRecord
      } else if (chunkErr && (chunkErr.code === '42703' || chunkErr.message?.includes('column'))) {
        const { data: legacyChunk } = await admin
          .from('document_chunks')
          .select('id, document_id, chunk_index, page_start, page_end, content')
          .eq('id', chunkId!)
          .eq('document_id', documentId)
          .maybeSingle()
        if (legacyChunk) {
          chunkRecord = legacyChunk as EvidenceChunkRecord
        }
      }
    }

    // 5. Fetch stored verified citations strictly scoped by conversation user_id
    let messageCitations: StoredVerifiedCitation[] = []
    if (convId && msgId) {
      const { data: msgRow } = await admin
        .from('conversation_messages')
        .select('verified_citations')
        .eq('id', msgId)
        .eq('conversation_id', convId)
        .eq('user_id', user.id)
        .maybeSingle()

      if (Array.isArray(msgRow?.verified_citations)) {
        messageCitations = msgRow.verified_citations as StoredVerifiedCitation[]
      }
    }

    // Collect every relevant page number needed to ground targets on this document
    const neededPages = new Set<number>([requestedPage])
    if (chunkRecord) {
      for (let p = chunkRecord.page_start; p <= Math.min(chunkRecord.page_end, chunkRecord.page_start + 5); p++) {
        neededPages.add(p)
      }
    }
    for (const c of messageCitations) {
      if (c.verified && c.matchedDocumentId === documentId) {
        neededPages.add(c.originalPageNumber ?? c.pageStart)
        neededPages.add(c.pageStart)
      }
    }

    // Fetch specific needed pages + matching keyword pages when searching inside the doc
    const pageRecordsMap = new Map<number, EvidencePageRecord>()

    async function fetchPagesByNumbers(pageNums: number[]): Promise<void> {
      if (pageNums.length === 0) return
      const { data: rows, error } = await admin
        .from('document_pages')
        .select('page_number, extracted_text, original_page_index, extraction_method, text_blocks')
        .eq('document_id', documentId)
        .in('page_number', pageNums)

      if (!error && Array.isArray(rows)) {
        for (const row of rows as EvidencePageRecord[]) {
          pageRecordsMap.set(row.page_number, row)
        }
      } else if (error && (error.code === '42703' || error.message?.includes('column'))) {
        const { data: legacyRows } = await admin
          .from('document_pages')
          .select('page_number, extracted_text')
          .eq('document_id', documentId)
          .in('page_number', pageNums)
        if (Array.isArray(legacyRows)) {
          for (const row of legacyRows as EvidencePageRecord[]) {
            pageRecordsMap.set(row.page_number, row)
          }
        }
      }
    }

    await fetchPagesByNumbers(Array.from(neededPages))

    // In keyword/hybrid search mode, fetch additional matching pages across the document for Next/Prev source nav
    if ((mode === 'keyword' || mode === 'hybrid') && query) {
      const terms = extractSearchTerms(query).tokens.slice(0, 4)
      if (terms.length > 0) {
        const orFilter = terms
          .map((t: string) => `extracted_text.ilike.%${t.replace(/[%_,()]/g, '')}%`)
          .join(',')
        if (orFilter) {
          const { data: searchRows, error: searchErr } = await admin
            .from('document_pages')
            .select('page_number, extracted_text, original_page_index, extraction_method, text_blocks')
            .eq('document_id', documentId)
            .or(orFilter)
            .order('page_number', { ascending: true })
            .limit(24)

          if (!searchErr && Array.isArray(searchRows)) {
            for (const row of searchRows as EvidencePageRecord[]) {
              pageRecordsMap.set(row.page_number, row)
            }
          } else if (searchErr && (searchErr.code === '42703' || searchErr.message?.includes('column'))) {
            const { data: legacySearchRows } = await admin
              .from('document_pages')
              .select('page_number, extracted_text')
              .eq('document_id', documentId)
              .or(orFilter)
              .order('page_number', { ascending: true })
              .limit(24)
            if (Array.isArray(legacySearchRows)) {
              for (const row of legacySearchRows as EvidencePageRecord[]) {
                pageRecordsMap.set(row.page_number, row)
              }
            }
          }
        }
      }
    }

    const resolved = resolveEvidenceTargetsFromRecords({
      documentId,
      mode,
      query,
      requestedPage,
      requestedChunkId: chunkId,
      requestedCitationId: citId,
      requestedOffset: offset,
      requestedAnchor: anchor,
      chunk: chunkRecord,
      pages: Array.from(pageRecordsMap.values()),
      messageCitations,
    })

    return NextResponse.json(
      {
        success: true,
        documentId,
        filename: doc.filename,
        totalPages: doc.page_count ?? null,
        targets: resolved.targets,
        activeTargetIndex: resolved.activeTargetIndex,
      },
      {
        headers: {
          'Cache-Control': 'private, no-store',
        },
      }
    )
  } catch (error: unknown) {
    console.error('[Evidence API] Unexpected error:', error)
    return NextResponse.json({ error: 'Failed to resolve source evidence' }, { status: 500 })
  }
}
