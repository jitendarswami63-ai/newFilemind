import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isSameOrigin } from '@/lib/validation/origin'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { hasActiveBiometricLease, revokeBiometricLease } from '@/lib/auth/webauthn'
import { invalidateUserSearchCache } from '@/lib/search/search-cache'
import { storageService, StorageProvider } from '@/lib/storage/storage-service'

export const dynamic = 'force-dynamic'

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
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
    .select(
      'id, filename, mime_type, file_size, original_file_size, storage_path, status, processing_stage, processing_attempts, doc_category, tags, extracted_data, page_count, is_locked, locked_at, error_message, processing_locked_at, embedding_status, embedding_locked_at, embedding_error, created_at, updated_at'
    )
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (error && (error.code === '42703' || error.message?.includes('is_locked') || error.message?.includes('original_file_size'))) {
    const fallback = await supabase
      .from('documents')
      .select(
        'id, filename, mime_type, file_size, storage_path, status, processing_stage, processing_attempts, doc_category, tags, extracted_data, page_count, error_message, processing_locked_at, embedding_status, embedding_locked_at, embedding_error, created_at, updated_at'
      )
      .eq('id', id)
      .eq('user_id', user.id)
      .single()
    doc = fallback.data ? { ...fallback.data, original_file_size: null, is_locked: false, locked_at: null } : null
    error = fallback.error
  }

  let isSharedRecipient = false
  let allowDownload = true

  if (error || !doc) {
    const { checkRestrictedDocumentAccess } = await import('@/lib/sharing/share-service')
    const restrictedCheck = await checkRestrictedDocumentAccess(id, user.id, user.email)

    if (restrictedCheck.authorized) {
      isSharedRecipient = true
      allowDownload = restrictedCheck.allowDownload

      const { createClient: createAdmin } = await import('@supabase/supabase-js')
      const adminSupabase = createAdmin(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!
      )
      const { data: sharedDoc } = await adminSupabase
        .from('documents')
        .select(
          'id, filename, mime_type, file_size, storage_path, status, processing_stage, processing_attempts, doc_category, tags, extracted_data, page_count, error_message, processing_locked_at, embedding_status, embedding_locked_at, embedding_error, created_at, updated_at'
        )
        .eq('id', id)
        .single()

      if (sharedDoc) {
        doc = {
          ...sharedDoc,
          original_file_size: null,
          is_locked: false,
          locked_at: null,
        }
        error = null
      }
    }
  }

  if (error || !doc) {
    return NextResponse.json({ error: 'Document not found or access denied' }, { status: 404 })
  }

  let isLeaseActive = true
  if (doc.is_locked) {
    isLeaseActive = await hasActiveBiometricLease(user.id, id)
  }

  return NextResponse.json({
    ...doc,
    is_lease_active: isLeaseActive,
    is_shared_recipient: isSharedRecipient,
    allow_download: allowDownload,
  })
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  const { id } = await params
  const supabase = await createClient()

  const auth = await verifyVaultAccess(supabase)
  if (!auth.authorized) {
    return NextResponse.json(
      { error: auth.error, code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
      { status: auth.status }
    )
  }
  const user = auth.user!

  let { data: doc, error: fetchError } = await supabase
    .from('documents')
    .select('storage_path, storage_provider, is_locked')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (fetchError && (fetchError.code === '42703' || fetchError.message?.includes('storage_provider'))) {
    const fallback = await supabase
      .from('documents')
      .select('storage_path, is_locked')
      .eq('id', id)
      .eq('user_id', user.id)
      .single()
    if (fallback.data) {
      doc = { ...fallback.data, storage_provider: undefined }
      fetchError = null
    }
  }

  if (fetchError || !doc) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 })
  }

  if (doc.is_locked) {
    const isLeaseActive = await hasActiveBiometricLease(user.id, id)
    if (!isLeaseActive) {
      return NextResponse.json(
        { error: 'Biometric authorization required to delete a locked document', code: 'BIOMETRIC_REQUIRED' },
        { status: 403 }
      )
    }
  }

  // Delete DB row FIRST (scoped strictly to id + authenticated user.id) using service role
  // so ON DELETE SET NULL cascades on admin-only tables (e.g. ai_usage_events) cannot fail
  // under user RLS and leave orphaned rows after deleting storage.
  const { getServiceRoleClient } = await import('@/lib/auth/webauthn')
  const adminClient = getServiceRoleClient()
  const { error: deleteError } = await adminClient
    .from('documents')
    .delete()
    .eq('id', id)
    .eq('user_id', user.id)

  if (deleteError) {
    console.error(`[DocumentDelete] Failed to delete doc ${id}:`, deleteError)
    return NextResponse.json(
      { error: deleteError.message || 'Failed to delete document' },
      { status: 500 }
    )
  }

  if (doc.storage_path) {
    try {
      await storageService.deleteFile(doc.storage_path, (doc.storage_provider as StorageProvider) || undefined)
    } catch (storageErr) {
      console.warn(`[DocumentDelete] DB row deleted for ${id}, but storage cleanup warned:`, storageErr)
    }
  }

  await revokeBiometricLease(user.id, id)
  invalidateUserSearchCache(user.id)

  return NextResponse.json({ success: true })
}
