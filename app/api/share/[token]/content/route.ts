import { NextRequest } from 'next/server'
import { validatePublicShareToken } from '@/lib/sharing/share-service'
import { storageService, StorageProvider } from '@/lib/storage/storage-service'
import { extractTrustedClientIp } from '@/lib/security/rate-limit'

export const dynamic = 'force-dynamic'

interface RouteContext {
  params: Promise<{ token: string }>
}

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { token } = await context.params
    const { searchParams } = new URL(request.url)
    const isDownload = searchParams.get('download') === 'true'

    const clientIp = extractTrustedClientIp(request)

    const validation = await validatePublicShareToken(token, clientIp)

    if (!validation.valid || !validation.share || !validation.document) {
      if (validation.reason === 'RATE_LIMITED') {
        return new Response('Too many requests. Please try again shortly.', {
          status: 429,
          headers: { 'Retry-After': '300' },
        })
      }
      if (validation.reason === 'REVOKED') {
        return new Response('This share link has been revoked.', { status: 410 })
      }
      if (validation.reason === 'EXPIRED') {
        return new Response('This share link has expired.', { status: 410 })
      }
      return new Response('Document share not found.', { status: 404 })
    }

    const { share, document: doc } = validation

    // Defense-in-depth: never serve locked documents or raw encrypted .enc ciphertext via public share
    const isEncryptedObject =
      typeof doc.storage_path === 'string' && doc.storage_path.toLowerCase().endsWith('.enc')
    if (typeof doc.is_locked !== 'boolean' || doc.is_locked || isEncryptedObject) {
      return new Response(
        JSON.stringify({ error: 'This document is protected and cannot be accessed via a public share link.' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )
    }

    // Enforce download permission server-side
    if (isDownload && !share.allow_download) {
      return new Response(
        JSON.stringify({ error: 'Downloads are disabled for this shared document.' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )
    }

    let fileBuffer: Buffer
    try {
      const { buffer } = await storageService.downloadBuffer(
        doc.storage_path,
        (doc.storage_provider as StorageProvider) || undefined
      )
      fileBuffer = buffer
    } catch (downloadError) {
      console.error('[Public Share Content API] Storage download error:', downloadError)
      return new Response('Unable to load document content from storage.', { status: 500 })
    }
    const dispositionType = isDownload ? 'attachment' : 'inline'
    const safeFilename = doc.filename.replace(/["\r\n]/g, '_')
    let safeMime = (doc.mime_type || 'application/pdf').trim()
    const lowerMime = safeMime.toLowerCase()

    if (lowerMime.includes('text/html') || lowerMime.includes('application/xhtml+xml')) {
      safeMime = 'text/plain; charset=utf-8'
    }

    const headers: Record<string, string> = {
      'Content-Type': safeMime,
      'Content-Disposition': `${dispositionType}; filename="${safeFilename}"`,
      'Content-Length': fileBuffer.length.toString(),
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
    }

    if (lowerMime.includes('image/svg+xml') || lowerMime.includes('xml')) {
      headers['Content-Security-Policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; script-src 'none'"
    }

    return new Response(new Uint8Array(fileBuffer), {
      status: 200,
      headers,
    })
  } catch (error: unknown) {
    console.error('[Public Share Content API] Unexpected error:', error)
    return new Response('Internal server error loading shared document.', { status: 500 })
  }
}
