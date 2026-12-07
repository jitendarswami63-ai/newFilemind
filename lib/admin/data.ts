import 'server-only'
import { createClient as createSupabaseAdminClient } from '@supabase/supabase-js'
import { PLAN_CONFIGS, PlanTier, formatBytes, getUserPlanTier } from '@/lib/subscription/plans'
import { getAdminDocumentStatusDisplay } from '@/lib/ai/indexing-budget'
import type { AdminPaymentTransaction } from './types'

export function getAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('Supabase admin credentials missing (NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY).')
  }

  return createSupabaseAdminClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })
}

export interface AdminOverviewStats {
  totalUsers: number
  newUsersToday: number
  newUsersThisMonth: number
  freeUsers: number
  proUsers: number
  eliteUsers: number
  paidProUsers: number
  manualProUsers: number
  paidEliteUsers: number
  manualEliteUsers: number
  totalPaidSubscribers: number
  totalManualGrants: number
  paidMrr: number
  theoreticalMrr: number
  waivedMonthlyValue: number
  oneTimePacksRevenue: number
  totalRealRevenue: number
  totalDocuments: number
  totalStorageBytes: number
  totalStorageFormatted: string
  totalAiQueries: number
  aiMessagesCount: number
  aiConversationsCount: number
  processingSuccessCount: number
  processingFailedCount: number
  successRate: number
  allTimeSuccessRate: number
  realSuccessCount: number
  realFailedCount: number
  realDocumentsCount: number
  devFixturesCount: number
}

export async function getAdminOverviewStats(): Promise<AdminOverviewStats> {
  const admin = getAdminClient()

  let totalUsers = 0
  let newUsersToday = 0
  let newUsersThisMonth = 0
  let freeUsers = 0
  let proUsers = 0
  let eliteUsers = 0
  let paidProUsers = 0
  let manualProUsers = 0
  let paidEliteUsers = 0
  let manualEliteUsers = 0
  let totalAiQueries = 0
  let totalRealRevenue = 0
  let oneTimePacksRevenue = 0

  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime()

  try {
    const { data: usersData, error: usersErr } = await admin.auth.admin.listUsers({
      page: 1,
      perPage: 1000,
    })

    if (!usersErr && usersData?.users) {
      const users = usersData.users
      totalUsers = users.length

      for (const u of users) {
        const createdAt = new Date(u.created_at).getTime()
        if (createdAt >= startOfToday) newUsersToday++
        if (createdAt >= startOfMonth) newUsersThisMonth++

        const appMeta = u.app_metadata || {}
        const tier = getUserPlanTier({ app_metadata: appMeta })
        const billingHistory = Array.isArray(appMeta.billing_history) ? appMeta.billing_history : []

        for (const tx of billingHistory) {
          if (tx.status === 'paid' || !tx.status) {
            const amt = Number(tx.amountINR || tx.priceINR) || 0
            totalRealRevenue += amt
            if (tx.type === 'storage_pack' || tx.packId) {
              oneTimePacksRevenue += amt
            }
          }
        }

        const hasPaidSub = billingHistory.some(
          (b) => b.type === 'subscription' && (b.status === 'paid' || !b.status)
        )

        if (tier === 'elite') {
          eliteUsers++
          if (hasPaidSub && !appMeta.manual_grant) {
            paidEliteUsers++
          } else if (hasPaidSub && appMeta.manual_grant) {
            paidEliteUsers++
          } else {
            manualEliteUsers++
          }
        } else if (tier === 'pro') {
          proUsers++
          if (hasPaidSub) {
            paidProUsers++
          } else {
            manualProUsers++
          }
        } else {
          freeUsers++
        }

        if (appMeta.ai_usage && typeof appMeta.ai_usage.count === 'number') {
          totalAiQueries += appMeta.ai_usage.count
        }
      }
    }
  } catch (err) {
    console.error('[getAdminOverviewStats] Error counting users:', err)
  }

  let aiMessagesCount = 0
  let aiConversationsCount = 0
  try {
    const { count: msgCount } = await admin
      .from('conversation_messages')
      .select('id', { count: 'exact', head: true })
    if (typeof msgCount === 'number') aiMessagesCount = msgCount

    const { count: userMsgCount } = await admin
      .from('conversation_messages')
      .select('id', { count: 'exact', head: true })
      .eq('role', 'user')

    const userQuestionsCount = typeof userMsgCount === 'number' ? userMsgCount : 0

    const { count: convCount } = await admin
      .from('conversations')
      .select('id', { count: 'exact', head: true })
    if (typeof convCount === 'number') aiConversationsCount = convCount

    const effectiveAiQueries = Math.max(totalAiQueries, userQuestionsCount, Math.ceil(aiMessagesCount / 2))
    totalAiQueries = effectiveAiQueries
  } catch (err) {
    console.error('[getAdminOverviewStats] Error querying conversations:', err)
  }

  const paidMrr = (paidProUsers * 249) + (paidEliteUsers * 499)
  const theoreticalMrr = (proUsers * 249) + (eliteUsers * 499)
  const waivedMonthlyValue = (manualProUsers * 249) + (manualEliteUsers * 499)
  const totalPaidSubscribers = paidProUsers + paidEliteUsers
  const totalManualGrants = manualProUsers + manualEliteUsers

  let totalDocuments = 0
  let totalStorageBytes = 0
  let processingSuccessCount = 0
  let processingFailedCount = 0
  let devFixturesCount = 0
  let realSuccessCount = 0
  let realFailedCount = 0

  try {
    const { data: docs, error: docsErr } = await admin
      .from('documents')
      .select('id, file_size, status, filename, created_at')

    if (!docsErr && Array.isArray(docs)) {
      totalDocuments = docs.length
      for (const doc of docs) {
        const size = Number(doc.file_size) || 0
        totalStorageBytes += size
        const status = doc.status
        const isSuccess = status === 'completed' || status === 'indexed' || status === 'ready'
        const isFailed = status === 'failed' || status === 'error'

        if (isSuccess) {
          processingSuccessCount++
        } else if (isFailed) {
          processingFailedCount++
        } else {
          processingSuccessCount++
        }

        const isDevFixture =
          (size <= 10 && (doc.filename.includes('test') || doc.filename.includes('exp'))) ||
          (doc.filename === 'invoice_sample.pdf' && doc.created_at && doc.created_at.startsWith('2026-09'))

        if (isDevFixture) {
          devFixturesCount++
        } else {
          if (isSuccess) {
            realSuccessCount++
          } else if (isFailed) {
            realFailedCount++
          } else {
            realSuccessCount++
          }
        }
      }
    }
  } catch (err) {
    console.error('[getAdminOverviewStats] Error calculating documents/storage:', err)
  }

  const allTimeTotal = processingSuccessCount + processingFailedCount
  const allTimeSuccessRate = allTimeTotal > 0 ? Math.round((processingSuccessCount / allTimeTotal) * 100) : 100

  const realTotal = realSuccessCount + realFailedCount
  const successRate = realTotal > 0 ? Math.round((realSuccessCount / realTotal) * 100) : allTimeSuccessRate

  return {
    totalUsers,
    newUsersToday,
    newUsersThisMonth,
    freeUsers,
    proUsers,
    eliteUsers,
    paidProUsers,
    manualProUsers,
    paidEliteUsers,
    manualEliteUsers,
    totalPaidSubscribers,
    totalManualGrants,
    paidMrr,
    theoreticalMrr,
    waivedMonthlyValue,
    oneTimePacksRevenue,
    totalRealRevenue,
    totalDocuments,
    totalStorageBytes,
    totalStorageFormatted: formatBytes(totalStorageBytes),
    totalAiQueries,
    aiMessagesCount,
    aiConversationsCount,
    processingSuccessCount,
    processingFailedCount,
    successRate,
    allTimeSuccessRate,
    realSuccessCount,
    realFailedCount,
    realDocumentsCount: realTotal,
    devFixturesCount,
  }
}

export interface AdminUserListItem {
  id: string
  email: string
  fullName: string
  tier: PlanTier
  planName: string
  isManualGrant: boolean
  isSuspended: boolean
  emailConfirmed: boolean
  createdAt: string
  lastSignInAt: string | null
  totalDocuments: number
  totalStorageBytes: number
  totalStorageFormatted: string
  aiQueriesCount: number
}

export interface AdminUsersFilter {
  page?: number
  limit?: number
  search?: string
  tier?: 'all' | 'free' | 'pro' | 'elite'
  status?: 'all' | 'active' | 'suspended'
}

export async function getAdminUsersList(filter: AdminUsersFilter = {}) {
  const admin = getAdminClient()
  const page = Math.max(1, filter.page || 1)
  const limit = Math.min(100, Math.max(1, filter.limit || 20))

  const { data: usersData, error: usersErr } = await admin.auth.admin.listUsers({
    page: 1,
    perPage: 1000,
  })

  if (usersErr || !usersData?.users) {
    return { users: [], total: 0, page, limit, totalPages: 0 }
  }

  let users = usersData.users

  const search = (filter.search || '').trim().toLowerCase()
  if (search) {
    users = users.filter((u) => {
      const email = (u.email || '').toLowerCase()
      const fullName = (u.user_metadata?.full_name || u.user_metadata?.name || '').toLowerCase()
      const id = u.id.toLowerCase()
      return email.includes(search) || fullName.includes(search) || id.includes(search)
    })
  }

  if (filter.tier && filter.tier !== 'all') {
    users = users.filter((u) => {
      const tier = getUserPlanTier({ app_metadata: u.app_metadata })
      if (filter.tier === 'elite') return tier === 'elite'
      if (filter.tier === 'pro') return tier === 'pro'
      return tier === 'free'
    })
  }

  if (filter.status && filter.status !== 'all') {
    users = users.filter((u) => {
      const isSuspended = Boolean(u.app_metadata?.is_suspended)
      if (filter.status === 'suspended') return isSuspended
      return !isSuspended
    })
  }

  const total = users.length
  const totalPages = Math.ceil(total / limit)
  const offset = (page - 1) * limit
  const paginatedUsers = users.slice(offset, offset + limit)

  const items: AdminUserListItem[] = paginatedUsers.map((u) => {
    const meta = u.user_metadata || {}
    const appMeta = u.app_metadata || {}
    const tier = getUserPlanTier({ app_metadata: appMeta })

    return {
      id: u.id,
      email: u.email || 'No Email',
      fullName: meta.full_name || meta.name || 'Anonymous User',
      tier,
      planName: PLAN_CONFIGS[tier]?.name || 'Free Tier',
      isManualGrant: Boolean(appMeta.manual_grant),
      isSuspended: Boolean(appMeta.is_suspended),
      emailConfirmed: Boolean(u.email_confirmed_at),
      createdAt: u.created_at,
      lastSignInAt: u.last_sign_in_at || null,
      totalDocuments: 0,
      totalStorageBytes: 0,
      totalStorageFormatted: '0 B',
      aiQueriesCount: Number(appMeta.ai_usage?.count) || 0,
    }
  })

  return {
    users: items,
    total,
    page,
    limit,
    totalPages,
  }
}

export async function getAdminUserDetail(userId: string) {
  const admin = getAdminClient()

  const { data: userData, error: userErr } = await admin.auth.admin.getUserById(userId)
  if (userErr || !userData?.user) {
    return null
  }

  const u = userData.user
  const meta = u.user_metadata || {}
  const appMeta = u.app_metadata || {}

  const tier: PlanTier = getUserPlanTier({ app_metadata: appMeta })

  let totalDocs = 0
  let totalStorageBytes = 0
  let recentDocuments: Array<{
    id: string
    title: string | null
    file_name: string
    filename: string
    file_size: number
    processing_status: string
    embedding_status: string | null
    display_status: string
    status_tone: 'success' | 'warning' | 'danger' | 'neutral'
    status: string
    created_at: string
  }> = []

  try {
    const { data: docs } = await admin
      .from('documents')
      .select('id, filename, file_size, status, embedding_status, tags, extracted_data, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })

    if (docs) {
      totalDocs = docs.length
      totalStorageBytes = docs.reduce((acc, d) => acc + (Number(d.file_size) || 0), 0)
      recentDocuments = docs.slice(0, 10).map((d) => {
        const display = getAdminDocumentStatusDisplay({
          status: d.status,
          embeddingStatus: d.embedding_status,
          tags: Array.isArray(d.tags) ? d.tags : null,
          extractedData:
            d.extracted_data && typeof d.extracted_data === 'object'
              ? (d.extracted_data as Record<string, unknown>)
              : null,
        })
        return {
          id: d.id,
          title: d.filename,
          file_name: d.filename,
          filename: d.filename,
          file_size: Number(d.file_size) || 0,
          processing_status: d.status || 'completed',
          embedding_status: d.embedding_status ?? null,
          display_status: display.label,
          status_tone: display.tone,
          status: d.status || 'completed',
          created_at: d.created_at,
        }
      })
    }
  } catch {}

  let grantHistory: Array<Record<string, unknown>> = []
  try {
    const { data: grants } = await admin
      .from('admin_subscription_grants')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })

    if (grants && grants.length > 0) grantHistory = grants
  } catch {}

  if (grantHistory.length === 0 && appMeta.manual_grant) {
    const mg = appMeta.manual_grant
    grantHistory = [
      {
        id: `grant_${userId}`,
        user_id: userId,
        user_email: u.email,
        tier: mg.tier || tier,
        duration_days: mg.duration_days || null,
        starts_at: mg.granted_at || u.created_at,
        expires_at: mg.expires_at || null,
        reason: mg.reason || 'Manual administrative access grant',
        status:
          mg.expires_at && new Date(mg.expires_at).getTime() < Date.now() ? 'expired' : 'active',
        created_at: mg.granted_at || u.created_at,
      },
    ]
  }

  const plan = PLAN_CONFIGS[tier]
  const additionalStorageBytes = Number(appMeta.additional_storage_bytes) || 0
  const includedStorageBytes = plan.includedStorageBytes
  const storageLimitBytes = includedStorageBytes + additionalStorageBytes
  const storageLimitFormatted = formatBytes(storageLimitBytes)
  const includedStorageFormatted = formatBytes(includedStorageBytes)
  const additionalStorageFormatted = formatBytes(additionalStorageBytes)

  return {
    id: u.id,
    email: u.email || 'No email',
    fullName: meta.full_name || meta.name || 'Anonymous User',
    emailConfirmed: Boolean(u.email_confirmed_at),
    createdAt: u.created_at,
    lastSignInAt: u.last_sign_in_at || null,
    isSuspended: Boolean(appMeta.is_suspended),
    suspensionReason: appMeta.suspension_reason || null,
    tier,
    plan,
    planName: plan.name,
    manualGrant: appMeta.manual_grant || null,
    billingHistory: Array.isArray(appMeta.billing_history) ? appMeta.billing_history : [],
    purchasedStoragePacks: Array.isArray(appMeta.purchased_storage_packs) ? appMeta.purchased_storage_packs : [],
    additionalStorageBytes,
    additionalStorageFormatted,
    includedStorageBytes,
    includedStorageFormatted,
    aiQueriesCount: Number(appMeta.ai_usage?.count) || 0,
    aiUsageCount: Number(appMeta.ai_usage?.count) || 0,
    totalDocuments: totalDocs,
    documentsCount: totalDocs,
    totalStorageBytes,
    storageBytes: totalStorageBytes,
    totalStorageFormatted: formatBytes(totalStorageBytes),
    storageFormatted: formatBytes(totalStorageBytes),
    storageLimitBytes,
    storageLimitFormatted,
    recentDocuments,
    documents: recentDocuments,
    grantHistory,
    userMetadata: meta,
    metadata: { ...meta, ...appMeta, byok_gemini_key: Boolean(appMeta.byok_configured || appMeta.byok_gemini_key) },
  }
}

export async function getAllAdminPayments(): Promise<AdminPaymentTransaction[]> {
  const admin = getAdminClient()
  const { data: usersData, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 })
  if (error || !usersData?.users) return []

  const transactions: AdminPaymentTransaction[] = []

  for (const u of usersData.users) {
    const meta = u.user_metadata || {}
    const appMeta = u.app_metadata || {}
    const email = u.email || 'N/A'
    const name = meta.full_name || meta.name || 'Anonymous User'
    const history = Array.isArray(appMeta.billing_history) ? appMeta.billing_history : []

    for (const item of history) {
      transactions.push({
        id: item.id || `tx_${item.paymentId || Math.random().toString(36).slice(2)}`,
        userId: u.id,
        userEmail: email,
        userName: name,
        date: item.date || item.purchasedAt || u.created_at,
        amountINR: Number(item.amountINR || item.priceINR) || 0,
        type: item.type || (item.packId ? 'storage_pack' : 'subscription'),
        planName: item.planName,
        planTier: item.planTier,
        packId: item.packId,
        packName: item.packName,
        orderId: item.orderId,
        paymentId: item.paymentId,
        status: item.status || 'paid',
        storageBytes: item.storageBytes,
        storageFormatted: item.storageBytes ? formatBytes(item.storageBytes) : undefined,
      })
    }
  }

  return transactions.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
}

export async function updateUserAccountStatus(params: {
  targetUserId: string
  targetUserEmail: string
  action: 'suspend' | 'reactivate'
  reason?: string
  adminId: string
  adminEmail: string
}) {
  const admin = getAdminClient()
  const { targetUserId, targetUserEmail, action, reason, adminId, adminEmail } = params

  const { data: userData, error: userLookupErr } = await admin.auth.admin.getUserById(targetUserId)
  if (userLookupErr || !userData?.user) {
    throw new Error('Target user not found.')
  }

  const currentAppMeta = userData.user.app_metadata || {}
  const isSuspended = action === 'suspend'

  const updatedAppMeta = {
    ...currentAppMeta,
    is_suspended: isSuspended,
    suspension_reason: isSuspended ? (reason || 'Administrative suspension') : null,
    suspension_updated_at: new Date().toISOString(),
    suspension_updated_by: adminEmail,
  }

  const { error: updateErr } = await admin.auth.admin.updateUserById(targetUserId, {
    app_metadata: updatedAppMeta,
  })

  if (updateErr) {
    throw new Error(`Failed to update account status: ${updateErr.message}`)
  }

  const { logAdminAction } = await import('./audit')
  await logAdminAction({
    adminId,
    adminEmail,
    actionType: isSuspended ? 'suspend_user' : 'reactivate_user',
    targetId: targetUserId,
    targetEmail: targetUserEmail,
    reason: reason || (isSuspended ? 'Account suspended' : 'Account reactivated'),
    details: {
      action,
    },
  })

  return { success: true, isSuspended }
}

