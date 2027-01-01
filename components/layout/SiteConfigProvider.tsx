'use client'

import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import {
  DEFAULT_PUBLIC_SITE_CONFIG,
  type PublicSiteConfig,
  shouldDisplayMaintenanceBanner,
} from '@/lib/site-config-shared'
import { MaintenanceBanner } from './MaintenanceBanner'

const SITE_CONFIG_CHANNEL = 'filemind_site_config'
const BACKGROUND_REFRESH_INTERVAL_MS = 120_000
const MIN_FOCUS_REFRESH_GAP_MS = 15_000

interface SiteConfigContextValue {
  config: PublicSiteConfig
  isAdmin: boolean
  refreshSiteConfig: () => Promise<void>
}

const SiteConfigContext = createContext<SiteConfigContextValue>({
  config: DEFAULT_PUBLIC_SITE_CONFIG,
  isAdmin: false,
  refreshSiteConfig: async () => {},
})

export function useSiteConfig() {
  return useContext(SiteConfigContext)
}

export function broadcastSiteConfigPublished(): void {
  if (typeof window === 'undefined') return
  try {
    window.dispatchEvent(new CustomEvent('filemind:cms-published'))
  } catch {}
  try {
    if ('BroadcastChannel' in window) {
      const channel = new BroadcastChannel(SITE_CONFIG_CHANNEL)
      channel.postMessage({ type: 'cms_published', at: Date.now() })
      channel.close()
    }
  } catch {}
}

interface SiteConfigProviderProps {
  initialConfig: PublicSiteConfig
  initialIsAdmin: boolean
  children: React.ReactNode
}

export function SiteConfigProvider({
  initialConfig,
  initialIsAdmin,
  children,
}: SiteConfigProviderProps) {
  const pathname = usePathname()
  const [config, setConfig] = useState<PublicSiteConfig>(initialConfig)
  const [isAdmin, setIsAdmin] = useState<boolean>(initialIsAdmin)
  const lastSyncRef = useRef<number>(0)
  const mountedRef = useRef<boolean>(true)
  const prevPathRef = useRef<string>(pathname)

  const syncFromServer = async (force = false) => {
    const now = Date.now()
    if (!force && now - lastSyncRef.current < MIN_FOCUS_REFRESH_GAP_MS) {
      return
    }
    lastSyncRef.current = now

    try {
      const res = await fetch('/api/site-config', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!res.ok || !mountedRef.current) return
      const payload = await res.json()
      if (!mountedRef.current) return

      if (payload?.config) {
        setConfig(payload.config as PublicSiteConfig)
      }
      if (typeof payload?.isAdmin === 'boolean') {
        setIsAdmin(payload.isAdmin)
      }
    } catch {}
  }

  useEffect(() => {
    mountedRef.current = true
    const syncRef = syncFromServer
    // Skip redundant immediate mount fetch because initialConfig is already SSR-fresh.
    lastSyncRef.current = Date.now()

    const interval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void syncRef(false)
      }
    }, BACKGROUND_REFRESH_INTERVAL_MS)

    const onFocusOrPageShow = () => {
      void syncRef(false)
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void syncRef(false)
      }
    }

    const onCustomPublish = () => {
      void syncRef(true)
    }

    window.addEventListener('focus', onFocusOrPageShow)
    window.addEventListener('pageshow', onFocusOrPageShow)
    window.addEventListener('filemind:cms-published', onCustomPublish)
    document.addEventListener('visibilitychange', onVisibilityChange)

    let channel: BroadcastChannel | null = null
    try {
      if ('BroadcastChannel' in window) {
        channel = new BroadcastChannel(SITE_CONFIG_CHANNEL)
        channel.onmessage = (event) => {
          if (event?.data?.type === 'cms_published') {
            void syncRef(true)
          }
        }
      }
    } catch {}

    let unsubscribeAuth: (() => void) | null = null
    try {
      const supabase = createClient()
      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange(() => {
        void syncRef(true)
      })
      unsubscribeAuth = () => subscription.unsubscribe()
    } catch {}

    return () => {
      mountedRef.current = false
      clearInterval(interval)
      window.removeEventListener('focus', onFocusOrPageShow)
      window.removeEventListener('pageshow', onFocusOrPageShow)
      window.removeEventListener('filemind:cms-published', onCustomPublish)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      try {
        channel?.close()
      } catch {}
      try {
        unsubscribeAuth?.()
      } catch {}
    }
  }, [])

  useEffect(() => {
    if (prevPathRef.current === pathname) return
    prevPathRef.current = pathname
    const t = setTimeout(() => {
      void syncFromServer(true)
    }, 0)
    return () => clearTimeout(t)
  }, [pathname])

  const showBanner = shouldDisplayMaintenanceBanner({
    maintenanceMode: config.maintenanceMode,
    isAdmin,
    pathname,
  })

  return (
    <SiteConfigContext.Provider
      value={{
        config,
        isAdmin,
        refreshSiteConfig: () => syncFromServer(true),
      }}
    >
      <MaintenanceBanner
        visible={showBanner}
        message={config.maintenanceMessage}
        supportEmail={config.supportEmail}
        variant="global"
      />
      {children}
    </SiteConfigContext.Provider>
  )
}
