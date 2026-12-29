import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isSameOrigin } from '@/lib/validation/origin'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { envelopeDecryptDocument } from '@/lib/crypto/document-encryption'
import { getServiceRoleClient, hasActiveBiometricLease } from '@/lib/auth/webauthn'
import { storageService, StorageProvider } from '@/lib/storage/storage-service'
import { invalidateUserSearchCache } from '@/lib/search/search-cache'
import { detectFileFormat } from '@/lib/files/file-types'

export const dynamic = 'force-dynamic'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  const { id: documentId } = await params
  const supabase = await createClient()

  const auth = await verifyVaultAccess(supabase)
  if (!auth.authorized || !auth.user) {
    return NextResponse.json(
      { error: auth.error, code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
      { status: auth.status }
    )
  }
  const user = auth.user

  const isLeaseActive = await hasActiveBiometricLease(user.id, documentId)
  if (!isLeaseActive) {
    return NextResponse.json(
      { error: 'Biometric authorization required to permanently unlock this document.', code: 'BIOMETRIC_REQUIRED' },
      { status: 403 }
    )
  }

  const supabaseAdmin = getServiceRoleClient()

  let { data: doc, error: fetchError } = await supabaseAdmin
    .from('documents')
    .select('id, user_id, filename, mime_type, storage_path, storage_provider, is_locked, encrypted_dek, dek_iv, dek_tag, file_iv, file_tag, key_version')
    .eq('id', documentId)
    .eq('user_id', user.id)
    .single()

  if (fetchError && (fetchError.code === '42703' || fetchError.message?.includes('storage_provider'))) {
    const fallback = await supabaseAdmin
      .from('documents')
      .select('id, user_id, filename, mime_type, storage_path, is_locked, encrypted_dek, dek_iv, dek_tag, file_iv, file_tag, key_version')
      .eq('id', documentId)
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

  if (!doc.is_locked) {
    return NextResponse.json({ success: true, message: 'Document is not locked', is_locked: false })
  }

  let ciphertextBuffer: Buffer
  let originalProvider: StorageProvider
  try {
    const downloaded = await storageService.downloadBuffer(
      doc.storage_path,
      (doc.storage_provider as StorageProvider) || undefined
    )
    ciphertextBuffer = downloaded.buffer
    originalProvider = downloaded.provider
  } catch {
    return NextResponse.json({ error: 'Failed to retrieve encrypted document from vault' }, { status: 500 })
  }

  let plaintextBuffer: Buffer
  try {
    plaintextBuffer = envelopeDecryptDocument(
      ciphertextBuffer,
      doc.encrypted_dek!,
      doc.dek_iv!,
      doc.dek_tag!,
      doc.file_iv!,
      doc.file_tag!,
      user.id,
      documentId,
      doc.key_version || 1
    )
  } catch {
    return NextResponse.json({ error: 'Decryption failed: corrupted ciphertext or authentication tag mismatch' }, { status: 500 })
  }

  const plaintextStoragePath = doc.storage_path.endsWith('.enc')
    ? doc.storage_path.slice(0, -4)
    : `${doc.storage_path}.pdf`

  const restoredMimeType =
    (doc as { mime_type?: string | null }).mime_type?.trim() ||
    detectFileFormat(doc.filename).mimeType ||
    'application/octet-stream'

  try {
    await storageService.uploadBuffer(
      plaintextStoragePath,
      plaintextBuffer,
      restoredMimeType,
      originalProvider,
      { ifNoneMatch: '*' }
    )
  } catch (uploadErr) {
    const msg = uploadErr instanceof Error ? uploadErr.message : String(uploadErr)
    const isPreconditionConflict =
      /PreconditionFailed|412|already exists|duplicate/i.test(msg)
    return NextResponse.json(
      {
        error: isPreconditionConflict
          ? 'An unlock operation is already in progress for this document.'
          : `Failed to restore plaintext document: ${msg}`,
      },
      { status: isPreconditionConflict ? 409 : 500 }
    )
  }

  // Atomic CAS update: transition only if the document is still locked at the exact expected storage_path.
  const { data: updatedRow, error: updateError } = await supabaseAdmin
    .from('documents')
    .update({
      is_locked: false,
      locked_at: null,
      encrypted_dek: null,
      dek_iv: null,
      dek_tag: null,
      file_iv: null,
      file_tag: null,
      storage_path: plaintextStoragePath,
    })
    .eq('id', documentId)
    .eq('user_id', user.id)
    .eq('is_locked', true)
    .eq('storage_path', doc.storage_path)
    .select('id')
    .maybeSingle()

  if (updateError) {
    await storageService.deleteFile(plaintextStoragePath, originalProvider)
    return NextResponse.json({ error: 'Failed to update document status' }, { status: 500 })
  }

  if (!updatedRow) {
    await storageService.deleteFile(plaintextStoragePath, originalProvider)
    return NextResponse.json(
      { error: 'Document state changed concurrently. Please refresh and try again.' },
      { status: 409 }
    )
  }

  await storageService.deleteFile(doc.storage_path, originalProvider)
  invalidateUserSearchCache(user.id)

  return NextResponse.json({
    success: true,
    is_locked: false,
    documentId,
  })
}
