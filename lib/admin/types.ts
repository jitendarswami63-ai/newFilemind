import type { PlanTier } from '../subscription/plans.ts'
export {
  type HeroContent,
  type AnnouncementContent,
  type PricingCopyContent,
  type SettingsContent,
  type CMSData,
  type PublicSiteConfig,
  DEFAULT_MAINTENANCE_MESSAGE,
  DEFAULT_CMS_DATA,
  DEFAULT_PUBLIC_SITE_CONFIG,
  normalizeCMSData,
  sanitizePublicSiteConfig,
  isAdminRoutePath,
  shouldDisplayMaintenanceBanner,
} from '../site-config-shared.ts'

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

export interface AdminUserDetail {
  id: string
  email: string
  fullName: string
  tier: PlanTier
  planName: string
  emailConfirmed: boolean
  createdAt: string
  lastSignInAt: string | null
  isSuspended: boolean
  storageBytes: number
  storageFormatted: string
  storageLimitBytes: number
  storageLimitFormatted: string
  includedStorageBytes?: number
  includedStorageFormatted?: string
  additionalStorageBytes?: number
  additionalStorageFormatted?: string
  documentsCount: number
  aiUsageCount: number
  manualGrant: Record<string, unknown> | null
  billingHistory?: Array<{
    id?: string
    date?: string
    amountINR?: number
    type?: string
    packId?: string
    packName?: string
    planName?: string
    planTier?: string
    orderId?: string
    paymentId?: string
    status?: string
    [key: string]: unknown
  }>
  purchasedStoragePacks?: Array<{
    packId?: string
    packName?: string
    storageBytes?: number
    priceINR?: number
    orderId?: string
    paymentId?: string
    purchasedAt?: string
    [key: string]: unknown
  }>
  metadata: Record<string, unknown>
  documents: Array<{
    id: string
    title: string | null
    file_name: string
    file_size: number
    processing_status: string
    embedding_status?: string | null
    display_status?: string
    status_tone?: 'success' | 'warning' | 'danger' | 'neutral'
    created_at: string
  }>
}

export interface AdminPaymentTransaction {
  id: string
  userId: string
  userEmail: string
  userName: string
  date: string
  amountINR: number
  type: 'subscription' | 'storage_pack' | string
  planName?: string
  planTier?: string
  packId?: string
  packName?: string
  orderId?: string
  paymentId?: string
  status: string
  storageBytes?: number
  storageFormatted?: string
}

export interface GrantRecord {
  id: string
  user_id: string
  user_email: string
  granted_by_email: string
  tier: 'pro' | 'elite'
  duration_days: number | null
  starts_at: string
  expires_at: string | null
  reason: string
  status: 'active' | 'revoked' | 'expired'
  created_at: string
}

export interface AuditLogItem {
  id: string
  admin_id: string
  admin_email: string
  action_type: string
  target_id: string | null
  target_email: string | null
  details: Record<string, unknown>
  reason: string | null
  created_at: string
}
