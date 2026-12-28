import { NextResponse } from 'next/server'
import { after } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getUserByokKey } from '@/lib/security/byok-store'
import { PDF_MAGIC_BYTES } from '@/lib/constants'
import { processDocument } from '@/lib/ai/processor'
import { processUniversalFile } from '@/lib/files/processing-engine'
import { detectFileFormat, isDangerousFile, validateMagicBytes } from '@/lib/files/file-types'
import { isSameOrigin } from '@/lib/validation/origin'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { broadcastJobStatusChange } from '@/lib/ai/telemetry/recorder'
import { reserveUserAiQuota, reconcileUserAiQuota } from '@/lib/ai/telemetry/quota'
import { formatBytes } from '@/lib/subscription/plans'
import { PDFDocument } from 'pdf-lib'
import { createClient as createSupabaseAdminClient } from '@supabase/supabase-js'
import { storageService } from '@/lib/storage/storage-service'
import { invalidateUserSearchCache } from '@/lib/search/search-cache'

export const maxDuration = 60
export const dynamic = 'force-dynamic'

interface ConfirmUploadBody {
  documentId?: string
  storagePath?: string
  fileSize?: number
  filename?: string
  skipImmediateProcessing?: boolean
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  const supabase = await createClient()

  const auth = await verifyVaultAccess(supabase)
  if (!auth.authorized) {
    return NextResponse.json(
      { error: auth.error, code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
      { status: auth.status }
    )
  }
  const user = auth.user!

  let body: ConfirmUploadBody
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const { documentId, storagePath } = body
  if (!documentId || !storagePath) {
    return NextResponse.json({ error: 'Missing parameters' }, { status: 400 })
  }

  const segments = storagePath.split('/')
  if (segments.length !== 3 || segments[0] !== user.id || segments[1] !== documentId) {
    return NextResponse.json({ error: 'Upload failed. Please try again.' }, { status: 400 })
  }

  const { data: existingDoc } = await supabase
    .from('documents')
    .select('id, status')
    .eq('id', documentId)
    .eq('user_id', user.id)
    .maybeSingle()

  if (existingDoc) {
    return NextResponse.json({ success: true, documentId: existingDoc.id, alreadyConfirmed: true })
  }

  // Enforce Cloudflare R2 for ALL new document uploads — reject missing R2 config or non-R2 uploads.
  if (!storageService.isR2Enabled()) {
    return NextResponse.json(
      {
        error: 'Cloudflare R2 storage is not configured. Cannot confirm new document upload.',
        code: 'R2_STORAGE_UNAVAILABLE',
      },
      { status: 503 }
    )
  }

  const headResult = await storageService.headObject(storagePath)

  if (!headResult) {
    return NextResponse.json({ error: 'Upload not found in Cloudflare R2 storage. Please try again.' }, { status: 400 })
  }

  if (headResult.provider !== 'r2') {
    return NextResponse.json(
      {
        error: 'New document uploads must be stored in Cloudflare R2.',
        code: 'R2_STORAGE_REQUIRED',
      },
      { status: 400 }
    )
  }

  const actualSize = headResult.size
  const storageProvider = 'r2' as const

  const entitlements = await getServerUserEntitlements(user.id, user.user_metadata)

  if (actualSize > entitlements.maxFileSizeBytes) {
    await storageService.deleteFile(storagePath, storageProvider)
    return NextResponse.json(
      {
        error: `File size (${formatBytes(actualSize)}) exceeds the ${entitlements.maxFileSizeMB} MB limit for ${entitlements.plan.name}. Upgrade your plan to upload larger files.`,
        code: 'FILE_SIZE_LIMIT_EXCEEDED',
      },
      { status: 400 }
    )
  }

  if (entitlements.usedStorageBytes + actualSize > entitlements.totalStorageBytes) {
    await storageService.deleteFile(storagePath, storageProvider)
    return NextResponse.json(
      {
        error: `Storage quota exceeded (${formatBytes(entitlements.totalStorageBytes)} limit, ${formatBytes(entitlements.availableStorageBytes)} remaining). Please delete old documents or purchase additional storage.`,
        code: 'STORAGE_QUOTA_EXCEEDED',
      },
      { status: 403 }
    )
  }

  const sanitizedFilename = segments[2]
  const displayFilename = typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim().slice(0, 200) : sanitizedFilename
  const detectedFormat = detectFileFormat(displayFilename)

  try {
    const magicBuffer = await storageService.getByteRange(storagePath, 0, 15, storageProvider)
    const bytes = new Uint8Array(magicBuffer)

    const dangerCheck = isDangerousFile(displayFilename, bytes)
    if (dangerCheck.dangerous) {
      await storageService.deleteFile(storagePath, storageProvider)
      return NextResponse.json({ error: dangerCheck.reason || 'Dangerous payload rejected.' }, { status: 400 })
    }

    if (detectedFormat.magicBytes && detectedFormat.magicBytes.length > 0) {
      const isValid = validateMagicBytes(detectedFormat, bytes)
      if (!isValid) {
        await storageService.deleteFile(storagePath, storageProvider)
        return NextResponse.json(
          { error: `The uploaded file does not match the valid signature for ${detectedFormat.label}.` },
          { status: 400 }
        )
      }
    }
  } catch {
    await storageService.deleteFile(storagePath, storageProvider)
    return NextResponse.json({ error: 'Upload validation failed. Please try again.' }, { status: 400 })
  }

  let createdWithAdminFallback = false

  if (storageProvider === 'r2') {
    // Re-check authoritative storage sum with service role right before insert to prevent concurrent R2 quota race
    const admin = createSupabaseAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
    const { data: currentDocs } = await admin
      .from('documents')
      .select('file_size')
      .eq('user_id', user.id)
    const liveUsedBytes = Array.isArray(currentDocs)
      ? currentDocs.reduce((acc, row) => acc + (Number(row.file_size) || 0), 0)
      : entitlements.usedStorageBytes

    if (liveUsedBytes + actualSize > entitlements.totalStorageBytes) {
      await storageService.deleteFile(storagePath, storageProvider)
      return NextResponse.json(
        {
          error: `Storage quota exceeded (${formatBytes(entitlements.totalStorageBytes)} limit). Please delete old documents or purchase additional storage.`,
          code: 'STORAGE_QUOTA_EXCEEDED',
        },
        { status: 403 }
      )
    }

    const { error: insertError } = await supabase
      .from('documents')
      .insert({
        id: documentId,
        user_id: user.id,
        filename: displayFilename,
        storage_path: storagePath,
        storage_provider: 'r2',
        file_size: actualSize,
        mime_type: detectedFormat.mimeType,
        doc_category: detectedFormat.category,
        status: 'pending',
      })

    if (insertError) {
      if (insertError.code === '42703' || insertError.message?.includes('storage_provider')) {
        const { error: retryError } = await supabase
          .from('documents')
          .insert({
            id: documentId,
            user_id: user.id,
            filename: displayFilename,
            storage_path: storagePath,
            file_size: actualSize,
            mime_type: detectedFormat.mimeType,
            doc_category: detectedFormat.category,
            status: 'pending',
          })

        if (retryError) {
          const { data: alreadyCreated } = await supabase
            .from('documents')
            .select('id')
            .eq('id', documentId)
            .eq('user_id', user.id)
            .maybeSingle()

          if (alreadyCreated) {
            return NextResponse.json({ success: true, documentId: alreadyCreated.id, alreadyConfirmed: true })
          }

          await storageService.deleteFile(storagePath, storageProvider)
          return NextResponse.json({ error: 'Database document creation failed.' }, { status: 500 })
        }
      } else {
        const { data: alreadyCreated } = await supabase
          .from('documents')
          .select('id')
          .eq('id', documentId)
          .eq('user_id', user.id)
          .maybeSingle()

        if (alreadyCreated) {
          return NextResponse.json({ success: true, documentId: alreadyCreated.id, alreadyConfirmed: true })
        }

        await storageService.deleteFile(storagePath, storageProvider)
        return NextResponse.json({ error: 'Database document creation failed.' }, { status: 500 })
      }
    }
  } else {
    const { data: rpcData, error: rpcError } = await supabase.rpc('create_document_with_quota', {
      p_id: documentId,
      p_user_id: user.id,
      p_filename: displayFilename,
      p_storage_path: storagePath,
      p_file_size: actualSize,
    })

    if (rpcError) {
      const { data: alreadyCreated } = await supabase
        .from('documents')
        .select('id')
        .eq('id', documentId)
        .eq('user_id', user.id)
        .maybeSingle()

      if (alreadyCreated) {
        return NextResponse.json({ success: true, documentId: alreadyCreated.id, alreadyConfirmed: true })
      }

      await storageService.deleteFile(storagePath, storageProvider)
      return NextResponse.json({ error: 'Upload failed. Please try again.' }, { status: 500 })
    }

    const resultStatus = Array.isArray(rpcData) && rpcData.length > 0 ? rpcData[0].result : rpcData

    if (resultStatus === 'rate_limited') {
      await storageService.deleteFile(storagePath, storageProvider)
      return NextResponse.json({ error: 'Upload rate limit reached. Try again later.' }, { status: 429 })
    }

    if (resultStatus === 'storage_quota_exceeded') {
      // Check if user has >2GB dynamic quota (Elite 10 GB or Add-on Storage Packs) where legacy 2GB RPC rejected prematurely
      const admin = createSupabaseAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!
      )
      const { data: currentDocs } = await admin
        .from('documents')
        .select('file_size')
        .eq('user_id', user.id)
      const liveUsedBytes = Array.isArray(currentDocs)
        ? currentDocs.reduce((acc, row) => acc + (Number(row.file_size) || 0), 0)
        : entitlements.usedStorageBytes

      if (liveUsedBytes + actualSize <= entitlements.totalStorageBytes) {
        const { error: fallbackInsertErr } = await admin
          .from('documents')
          .insert({
            id: documentId,
            user_id: user.id,
            filename: displayFilename,
            storage_path: storagePath,
            file_size: actualSize,
            mime_type: detectedFormat.mimeType,
            doc_category: detectedFormat.category,
            status: 'pending',
          })

        if (fallbackInsertErr) {
          await storageService.deleteFile(storagePath, storageProvider)
          return NextResponse.json({ error: 'Upload failed. Please try again.' }, { status: 500 })
        }
        createdWithAdminFallback = true
      } else {
        await storageService.deleteFile(storagePath, storageProvider)
        return NextResponse.json(
          { error: `Storage quota exceeded (${formatBytes(entitlements.totalStorageBytes)} limit). Please delete old documents or upgrade your storage.` },
          { status: 403 }
        )
      }
    }

    if (!createdWithAdminFallback) {
      try {
        const admin = createSupabaseAdminClient(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.SUPABASE_SERVICE_ROLE_KEY!
        )
        await admin
          .from('documents')
          .update({
            mime_type: detectedFormat.mimeType,
            doc_category: detectedFormat.category,
          })
          .eq('id', documentId)
      } catch (updateErr) {
        console.warn('[ConfirmUpload] Failed to update format metadata:', updateErr)
      }
    }
  }

  if (!entitlements.hasAiFeatures) {
    after(async () => {
      try {
        const admin = createSupabaseAdminClient(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.SUPABASE_SERVICE_ROLE_KEY!
        )
        const { buffer: fileBuf } = await storageService.downloadBuffer(storagePath, storageProvider)
        let pageCount = 1
        if (fileBuf && detectedFormat.extension === 'pdf') {
          try {
            const pdfDoc = await PDFDocument.load(fileBuf, { ignoreEncryption: true })
            pageCount = pdfDoc.getPageCount()
          } catch {}
        }

        const freeUpdatePayload = {
          status: 'completed',
          embedding_status: 'completed',
          embedding_error: null,
          page_count: pageCount,
          doc_category: detectedFormat.category || 'Standard Document',
          tags: ['Free Tier'],
          extracted_data: { notice: 'Free Tier storage - AI document understanding available on Pro & Elite' },
        }

        const { error: freeUpdateErr } = await admin
          .from('documents')
          .update({
            ...freeUpdatePayload,
            storage_provider: storageProvider,
          })
          .eq('id', documentId)

        if (freeUpdateErr && (freeUpdateErr.code === '42703' || freeUpdateErr.message?.includes('storage_provider'))) {
          await admin
            .from('documents')
            .update(freeUpdatePayload)
            .eq('id', documentId)
        }
      } catch (freeErr) {
        console.warn('[ConfirmUpload] Error setting completed status for free user doc:', freeErr)
      } finally {
        invalidateUserSearchCache(user.id)
      }
    })
    invalidateUserSearchCache(user.id)
    return NextResponse.json({ success: true, documentId, plan: 'free' })
  }

  const byokApiKey = await getUserByokKey(user.id)
  const isStrictFreeByok = !entitlements.isPaidPlan && Boolean(byokApiKey)

  await broadcastJobStatusChange({
    documentId,
    userId: user.id,
    feature: 'document_upload',
    status: 'document_uploaded',
    detail: `tier=${entitlements.tier}`,
  })

  const skipImmediate = body.skipImmediateProcessing
  if (!skipImmediate) {
    const reservation = await reserveUserAiQuota({
      userId: user.id,
      feature: 'document_extraction',
      tier: entitlements.tier,
      estimatedTokens: 0,
      skipHardLimits: isStrictFreeByok,
    })

    if (!reservation.allowed) {
      return NextResponse.json({
        success: true,
        documentId,
        plan: entitlements.tier,
        aiProcessingDeferred: true,
        reason: reservation.statusMessage,
        code: reservation.reasonCode,
      })
    }

    await reconcileUserAiQuota({
      reservationId: reservation.reservationId,
      userId: user.id,
      countRequest: false,
      tier: entitlements.tier,
    })

    after(async () => {
      await processUniversalFile(documentId, undefined, byokApiKey)
    })
  }

  invalidateUserSearchCache(user.id)
  return NextResponse.json({ success: true, documentId, plan: entitlements.tier })
}
