import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { headers } from 'next/headers'
import { getAuthenticatedUser } from '@/lib/supabase/server'
import { isUserEmailVerified } from '@/lib/auth/otp'
import { DashboardShell } from '@/components/layout/DashboardShell'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: {
    default: 'Workspace',
    template: '%s | FileMind',
  },
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: {
      index: false,
      follow: false,
      noimageindex: true,
    },
  },
}

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const user = await getAuthenticatedUser()

  if (!user) {
    const headerList = await headers()
    const targetUrl = headerList.get('x-url') || '/dashboard'
    const safeTarget = targetUrl.startsWith('/') && !targetUrl.startsWith('//') && !targetUrl.startsWith('/\\')
      ? targetUrl
      : '/dashboard'
    redirect(`/login?next=${encodeURIComponent(safeTarget)}`)
  }

  if (!isUserEmailVerified(user)) {
    const emailQuery = user.email ? `?email=${encodeURIComponent(user.email)}` : ''
    redirect(`/verify-email${emailQuery}`)
  }

  return <DashboardShell user={user}>{children}</DashboardShell>
}
