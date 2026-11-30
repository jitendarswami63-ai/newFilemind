'use client'

import React from 'react'
import { SidebarProvider } from './SidebarContext'
import { Sidebar } from './Sidebar'
import { MobileNav } from './MobileNav'
import { UpgradeModalProvider } from '@/components/subscription/UpgradeModalContext'
import { UserPlanProvider } from '@/lib/subscription/plan'

type ShellUser = { id?: string; email?: string; user_metadata?: Record<string, unknown> } | null

function DashboardInnerShell({
  user,
  children,
}: {
  user: ShellUser
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-1 min-h-0 w-full bg-[#F3EFE5] text-[#292720]">
      <Sidebar user={user} />
      <div className="flex-1 flex flex-col min-w-0 w-full">
        <MobileNav user={user} />
        <main id="main-content" tabIndex={-1} className="flex-1 p-4 sm:p-6 md:p-8 w-full max-w-7xl mx-auto box-border focus:outline-none">
          {children}
        </main>
      </div>
    </div>
  )
}

export function DashboardShell({
  user,
  children,
}: {
  user: ShellUser
  children: React.ReactNode
}) {
  return (
    <UserPlanProvider initialUser={user}>
      <UpgradeModalProvider user={user}>
        <SidebarProvider>
          <DashboardInnerShell user={user}>{children}</DashboardInnerShell>
        </SidebarProvider>
      </UpgradeModalProvider>
    </UserPlanProvider>
  )
}
