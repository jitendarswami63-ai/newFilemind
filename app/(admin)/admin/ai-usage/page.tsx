import React from 'react'
import { redirect } from 'next/navigation'
import { getAuthorizedAdmin } from '@/lib/admin/auth'
import {
  getAdminAiUsageUsers,
  getAiUsageDashboardSnapshot,
} from '@/lib/admin/ai-usage-data'
import { getAiCommandCenterSnapshot } from '@/lib/admin/ai-command-center-data'
import { AiUsageDashboard } from '@/components/admin/ai-usage/AiUsageDashboard'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default async function AdminAiUsagePage() {
  const admin = await getAuthorizedAdmin()
  if (!admin) {
    redirect('/dashboard')
  }

  const [initialSnapshot, initialUsers, initialCommandCenter] = await Promise.all([
    getAiUsageDashboardSnapshot({ range: '24h' }),
    getAdminAiUsageUsers({ range: '30d', page: 1, limit: 25 }),
    getAiCommandCenterSnapshot({ range: '30d' }),
  ])

  return (
    <AiUsageDashboard
      initialSnapshot={initialSnapshot}
      initialCommandCenter={initialCommandCenter}
      initialUsers={{
        users: initialUsers.users,
        total: initialUsers.total,
        page: initialUsers.page,
        totalPages: initialUsers.totalPages,
      }}
    />
  )
}
