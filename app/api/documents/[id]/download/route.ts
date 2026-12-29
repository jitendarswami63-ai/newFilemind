import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { VIEWER_SIGNED_URL_EXPIRY, DOWNLOAD_SIGNED_URL_EXPIRY } from '@/lib/constants'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { hasActiveBiometricLease } from '@/lib/auth/webauthn'
import { storageService, StorageProvider } from '@/lib/storage/storage-service'

export const dynamic = 'force-dynamic'

function isMissingStorageProviderColumnError(
  error?: { code?: string | null; message?: string | null } | null
): boolean {
  return Boolean(
    error &&
      error.code === '42703' &&
      typeof error.message === 'string' &&
      /storage_provider/i.test(error.message)
  )
}

function isNotFoundError(
  error?: { code?: string | null; message?: string | null } | null
): boolean {
  return Boolean(error && error.code === 'PGRST116')
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    const { searchParams } = new URL(request.url)
    const type = searchParams.get('type') || 'viewer'

    const supabase = await createClient()

    const auth = await verifyVaultAccess(supabase)
    if (!auth.authorized) {
      return NextResponse.json(
        { error: auth.error, code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
        { status: auth.status }
      )
    }
    const user = auth.user!

    let { data: doc, error } = await supabase
      .from('documents')
      .select('filename, storage_path, storage_provider, is_locked')
      .eq('id', id)
      .eq('user_id', user.id)
      .single()

    if (isMissingStorageProviderColumnError(error)) {
      const fallback = await supabase
        .from('documents')
        .select('filename, storage_path, is_locked')
        .eq('id', id)
        .eq('user_id', user.id)
        .single()
      doc = fallback.data ? { ...fallback.data, storage_provider: undefined } : null
      error = fallback.error
    }

    // Fail closed if a non-404 database error prevented reading lock status reliably.
    if (error && !isNotFoundError(error)) {
      console.error('[Download API] Failed to verify document lock status:', error)
      return NextResponse.json(
        {
          error: 'Unable to verify document authorization state. Please try again later.',
          code: 'LOCK_STATUS_UNAVAILABLE',
        },
        { status: 503 }
      )
    }

    let recipientAllowDownload = true

    if (error || !doc) {
      // Check if user is an authorized recipient under restricted sharing
      const { checkRestrictedDocumentAccess } = await import('@/lib/sharing/share-service')
      const restrictedCheck = await checkRestrictedDocumentAccess(id, user.id, user.email)

      if (restrictedCheck.authorized) {
        recipientAllowDownload = restrictedCheck.allowDownload

        if (type === 'download' && !recipientAllowDownload) {
          return NextResponse.json(
            {
              error: 'The document owner has disabled downloads for this shared document.',
              code: 'DOWNLOAD_FORBIDDEN',
            },
            { status: 403 }
          )
        }

        // Fetch document storage_path via admin client since caller is a verified recipient
        const { createClient: createAdmin } = await import('@supabase/supabase-js')
        const adminSupabase = createAdmin(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.SUPABASE_SERVICE_ROLE_KEY!
        )
        let { data: sharedDoc, error: sharedErr } = await adminSupabase
          .from('documents')
          .select('filename, storage_path, storage_provider, is_locked')
          .eq('id', id)
          .single()

        if (isMissingStorageProviderColumnError(sharedErr)) {
          const sharedFallback = await adminSupabase
            .from('documents')
            .select('filename, storage_path, is_locked')
            .eq('id', id)
            .single()
          sharedDoc = sharedFallback.data
            ? { ...sharedFallback.data, storage_provider: undefined }
            : null
          sharedErr = sharedFallback.error
        }

        if (sharedErr && !isNotFoundError(sharedErr)) {
          console.error('[Download API] Failed to verify shared document lock status:', sharedErr)
          return NextResponse.json(
            {
              error: 'Unable to verify document authorization state. Please try again later.',
              code: 'LOCK_STATUS_UNAVAILABLE',
            },
            { status: 503 }
          )
        }

        if (sharedDoc) {
          doc = sharedDoc
          error = null
        }
      }
    }

    if (error || !doc) {
      return NextResponse.json({ error: 'Document not found or access denied' }, { status: 404 })
    }

    // Never issue a signed URL when lock status cannot be established as an explicit boolean.
    if (typeof doc.is_locked !== 'boolean') {
      console.error('[Download API] Document lock status missing or invalid for id:', id)
      return NextResponse.json(
        {
          error: 'Unable to verify document authorization state. Please try again later.',
          code: 'LOCK_STATUS_UNAVAILABLE',
        },
        { status: 503 }
      )
    }

    const isEncryptedObject =
      typeof doc.storage_path === 'string' && doc.storage_path.toLowerCase().endsWith('.enc')

    if (doc.is_locked || isEncryptedObject) {
      const isLeaseActive = await hasActiveBiometricLease(user.id, id)
      if (!isLeaseActive) {
        return NextResponse.json(
          {
            error: 'Biometric authorization required to access this document.',
            code: 'BIOMETRIC_REQUIRED',
            is_locked: true,
          },
          { status: 403 }
        )
      }

      return NextResponse.json({
        signedUrl: `/api/documents/${id}/view`,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        storagePath: doc.storage_path,
        isEncryptedStream: true,
      })
    }

    const expiry = type === 'download' ? DOWNLOAD_SIGNED_URL_EXPIRY : VIEWER_SIGNED_URL_EXPIRY
    let signedUrl: string

    if (type === 'viewer') {
      signedUrl = `/api/documents/${id}/view`
    } else {
      try {
        signedUrl = await storageService.getSignedDownloadUrl(
          doc.storage_path,
          expiry,
          (doc.filename as string) || 'document.pdf',
          (doc.storage_provider as StorageProvider) || undefined
        )
      } catch (signErr) {
        console.error('[Download API] Storage signing error:', signErr)
        return NextResponse.json({ error: 'Could not generate URL for document' }, { status: 500 })
      }
    }

    const expiresAt = new Date(Date.now() + expiry * 1000).toISOString()

    return NextResponse.json({
      signedUrl,
      expiresAt,
      storagePath: doc.storage_path,
    })
  } catch (err: unknown) {
    console.error('[Download API] Unexpected error:', err instanceof Error ? err.message : 'error')
    return NextResponse.json(
      { error: 'Unable to generate document viewer URL. Please try again.' },
      { status: 500 }
    )
  }
}
