import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isSameOrigin } from '@/lib/validation/origin'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { envelopeEncryptDocument, envelopeDecryptDocument } from '@/lib/crypto/document-encryption'
import { getServiceRoleClient, listUserBiometricCredentials } from '@/lib/auth/webauthn'
import { storageService, StorageProvider } from '@/lib/storage/storage-service'
import { invalidateUserSearchCache } from '@/lib/search/search-cache'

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

  const creds = await listUserBiometricCredentials(user.id)
  if (creds.length === 0) {
    return NextResponse.json(
      { error: 'Please enroll Windows Hello or Touch ID in Settings before locking sensitive documents.' },
      { status: 400 }
    )
  }

  const supabaseAdmin = getServiceRoleClient()

  let { data: doc, error: fetchError } = await supabaseAdmin
    .from('documents')
    .select('id, user_id, filename, storage_path, storage_provider, is_locked')
    .eq('id', documentId)
    .eq('user_id', user.id)
    .single()

  if (fetchError && (fetchError.code === '42703' || fetchError.message?.includes('storage_provider'))) {
    const fallback = await supabaseAdmin
      .from('documents')
      .select('id, user_id, filename, storage_path, is_locked')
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

  if (doc.is_locked) {
    return NextResponse.json({ success: true, message: 'Document is already locked', is_locked: true })
  }

  let plaintextBuffer: Buffer
  let originalProvider: StorageProvider
  try {
    const downloaded = await storageService.downloadBuffer(
      doc.storage_path,
      (doc.storage_provider as StorageProvider) || undefined
    )
    plaintextBuffer = downloaded.buffer
    originalProvider = downloaded.provider
  } catch {
    return NextResponse.json({ error: 'Failed to retrieve document from storage' }, { status: 500 })
  }

  const envelope = envelopeEncryptDocument(plaintextBuffer, user.id, documentId, 1)

  try {
    const verifiedPlaintext = envelopeDecryptDocument(
      envelope.ciphertextBuffer,
      envelope.encryptedDek,
      envelope.dekIv,
      envelope.dekTag,
      envelope.fileIv,
      envelope.fileTag,
      user.id,
      documentId,
      1
    )
    if (!verifiedPlaintext.equals(plaintextBuffer)) {
      throw new Error('Integrity self-test mismatch')
    }
  } catch {
    return NextResponse.json({ error: 'Encryption integrity self-test failed. Aborting.' }, { status: 500 })
  }

  const encryptedStoragePath = `${doc.storage_path}.enc`

  try {
    await storageService.uploadBuffer(
      encryptedStoragePath,
      envelope.ciphertextBuffer,
      'application/octet-stream',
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
          ? 'A lock operation is already in progress for this document.'
          : `Failed to save encrypted document to vault: ${msg}`,
      },
      { status: isPreconditionConflict ? 409 : 500 }
    )
  }

  // Atomic CAS update: transition only if the document is still unlocked at the exact expected storage_path.
  const { data: updatedRow, error: updateError } = await supabaseAdmin
    .from('documents')
    .update({
      is_locked: true,
      locked_at: new Date().toISOString(),
      key_version: 1,
      encrypted_dek: envelope.encryptedDek,
      dek_iv: envelope.dekIv,
      dek_tag: envelope.dekTag,
      file_iv: envelope.fileIv,
      file_tag: envelope.fileTag,
      storage_path: encryptedStoragePath,
    })
    .eq('id', documentId)
    .eq('user_id', user.id)
    .eq('is_locked', false)
    .eq('storage_path', doc.storage_path)
    .select('id')
    .maybeSingle()

  if (updateError) {
    await storageService.deleteFile(encryptedStoragePath, originalProvider)
    return NextResponse.json({ error: `Failed to update document security status: ${updateError.message}` }, { status: 500 })
  }

  if (!updatedRow) {
    await storageService.deleteFile(encryptedStoragePath, originalProvider)
    return NextResponse.json(
      { error: 'Document state changed concurrently. Please refresh and try again.' },
      { status: 409 }
    )
  }

  // Revoke any active public shares so locked documents are no longer exposed via public links.
  // Note: /api/share/[token]/content also independently enforces a 403 guard on is_locked / .enc.
  const { error: shareRevokeError } = await supabaseAdmin
    .from('document_shares')
    .update({ revoked_at: new Date().toISOString() })
    .eq('document_id', documentId)
    .eq('sharing_mode', 'public')
    .is('revoked_at', null)

  if (shareRevokeError && shareRevokeError.code !== '42P01') {
    console.warn(`[DocumentLock] Public share revocation warning for ${documentId}:`, shareRevokeError.message)
  }

  await storageService.deleteFile(doc.storage_path, originalProvider)
  invalidateUserSearchCache(user.id)

  return NextResponse.json({
    success: true,
    is_locked: true,
    documentId,
  })
}
