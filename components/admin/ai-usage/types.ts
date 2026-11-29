import type {
  AiUsageOverviewMetrics,
  AiUsageUserConsumptionRow,
  ProviderHealthSummary,
  SafeActivityFeedItem,
} from '@/lib/admin/ai-usage-data'
import type {
  GroupedUsageMetric,
  ResolvedDateWindow,
  TimeBucketPoint,
} from '@/lib/admin/ai-usage-aggregator'
import type { AiAlertConfigRow } from '@/lib/ai/telemetry/alerts'
import type { FxRateRow, ModelPricingRow } from '@/lib/ai/telemetry/pricing-core'
import type { PlanDefaultLimitRow, EffectiveAiLimits, UserQuotaStatusSummary } from '@/lib/ai/telemetry/quota-core'

export type {
  AiUsageOverviewMetrics,
  AiUsageUserConsumptionRow,
  ProviderHealthSummary,
  SafeActivityFeedItem,
  GroupedUsageMetric,
  ResolvedDateWindow,
  TimeBucketPoint,
  AiAlertConfigRow,
  FxRateRow,
  ModelPricingRow,
  PlanDefaultLimitRow,
  EffectiveAiLimits,
  UserQuotaStatusSummary,
}

export interface AiAlertItem {
  id: string
  alert_key: string
  alert_type: string
  severity: 'info' | 'warning' | 'critical'
  user_id: string | null
  provider: string | null
  model: string | null
  title: string
  message: string
  metadata: Record<string, unknown>
  status: 'open' | 'acknowledged' | 'resolved'
  occurrence_count: number
  last_triggered_at: string
  acknowledged_at: string | null
  acknowledged_by: string | null
  created_at: string
}

export interface AiLeaderboardUserItem {
  userId: string
  email: string
  name: string
  plan: string
  totalTokens: number
  estimatedCostUsd: number
  estimatedCostInr: number
  requests: number
}

export interface AiUsageSnapshot {
  migrationPending: boolean
  generatedAt: string
  window: ResolvedDateWindow
  overview: AiUsageOverviewMetrics
  timeSeries: TimeBucketPoint[]
  byModel: GroupedUsageMetric[]
  byFeature: GroupedUsageMetric[]
  byPlan: GroupedUsageMetric[]
  leaderboards: {
    topUsersByTokens: AiLeaderboardUserItem[]
    topUsersByCost: AiLeaderboardUserItem[]
    topUsersByRequests: AiLeaderboardUserItem[]
    mostExpensiveFeatures: GroupedUsageMetric[]
    mostUsedModels: GroupedUsageMetric[]
    mostExpensiveTiers: GroupedUsageMetric[]
  }
  providerHealth: ProviderHealthSummary[]
  recentErrors: SafeActivityFeedItem[]
  providerQuotaRemaining: {
    status: 'unavailable'
    note: string
  }
  activityFeed: SafeActivityFeedItem[]
  pricingCatalog: ModelPricingRow[]
  fxRate: FxRateRow
  planDefaultLimits: PlanDefaultLimitRow[]
  alertConfig: AiAlertConfigRow
  alerts: AiAlertItem[]
  costBillingNotice: string
}

export interface AiUsageUserDetailResponse {
  user: {
    id: string
    email: string
    fullName: string
    tier: 'free' | 'pro' | 'elite'
    isManualGrant: boolean
    isSuspended: boolean
    lastSignInAt: string | null
    createdAt: string
  }
  effectiveLimits: EffectiveAiLimits
  rawOverride: Record<string, unknown> | null
  quotaStatus: UserQuotaStatusSummary
  timeSeries30d: TimeBucketPoint[]
  byModel: GroupedUsageMetric[]
  byFeature: GroupedUsageMetric[]
  recentEvents: SafeActivityFeedItem[]
  alerts: AiAlertItem[]
}

export interface LiveBroadcastPulse {
  event: string
  emitted_at: string
  payload: Record<string, unknown>
}
