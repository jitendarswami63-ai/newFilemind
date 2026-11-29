'use client'

import { useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import type { LiveBroadcastPulse } from './types'

export type RealtimeConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'migration_pending'
  | 'error'

const BROADCAST_EVENTS = [
  'request_started',
  'request_completed',
  'request_failed',
  'job_status_changed',
  'quota_updated',
  'provider_health_updated',
  'alert_triggered',
  'pricing_updated',
] as const

interface UseAdminAiRealtimeOptions {
  enabled?: boolean
  onPulse?: (pulse: LiveBroadcastPulse) => void
  onRefreshRequested: () => void
}

/**
 * Maintains an authenticated private Supabase Realtime Broadcast connection on
 * `admin:ai-telemetry`, with automatic reconnection, debounced snapshot syncing,
 * and immediate missed-event catch-up on reconnect.
 */
export function useAdminAiRealtime({
  enabled = true,
  onPulse,
  onRefreshRequested,
}: UseAdminAiRealtimeOptions) {
  const [status, setStatus] = useState<RealtimeConnectionStatus>('connecting')
  const [lastEventAt, setLastEventAt] = useState<string | null>(null)
  const [eventsReceived, setEventsReceived] = useState(0)

  const onPulseRef = useRef(onPulse)
  const onRefreshRef = useRef(onRefreshRequested)
  useEffect(() => {
    onPulseRef.current = onPulse
    onRefreshRef.current = onRefreshRequested
  }, [onPulse, onRefreshRequested])

  useEffect(() => {
    if (!enabled) return

    let disposed = false
    let supabase = createClient()
    let activeChannel: ReturnType<typeof supabase.channel> | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let sessionRenewTimer: ReturnType<typeof setInterval> | null = null
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectAttempt = 0
    let hasConnectedOnce = false

    const scheduleSnapshotRefresh = (immediate = false) => {
      if (disposed) return
      if (debounceTimer) clearTimeout(debounceTimer)
      if (immediate) {
        onRefreshRef.current()
        return
      }
      debounceTimer = setTimeout(() => {
        if (!disposed) onRefreshRef.current()
      }, 450)
    }

    const cleanupChannel = async () => {
      if (activeChannel) {
        const ch = activeChannel
        activeChannel = null
        try {
          await supabase.removeChannel(ch)
        } catch {}
      }
    }

    const connect = async () => {
      if (disposed) return
      setStatus(hasConnectedOnce ? 'reconnecting' : 'connecting')

      try {
        const authRes = await fetch('/api/admin/ai-usage/realtime-session', {
          method: 'POST',
        })
        if (!authRes.ok) {
          throw new Error(`Realtime authorization HTTP ${authRes.status}`)
        }
        const authJson = (await authRes.json()) as {
          authorized?: boolean
          migrationPending?: boolean
          topic?: string
        }

        if (authJson.migrationPending) {
          if (!disposed) setStatus('migration_pending')
          return
        }

        if (!authJson.authorized || !authJson.topic) {
          throw new Error('Admin realtime channel authorization denied')
        }

        await cleanupChannel()
        supabase = createClient()
        const channel = supabase.channel(authJson.topic, {
          config: {
            private: true,
            broadcast: { self: false, ack: false },
          },
        })
        activeChannel = channel

        for (const eventName of BROADCAST_EVENTS) {
          channel.on(
            'broadcast',
            { event: eventName },
            (message: { payload?: Record<string, unknown> }) => {
              if (disposed) return
              const rawPayload = (message?.payload || {}) as Record<string, unknown>
              const nowIso = String(rawPayload.emitted_at || new Date().toISOString())
              setLastEventAt(nowIso)
              setEventsReceived((c) => c + 1)

              onPulseRef.current?.({
                event: eventName,
                emitted_at: nowIso,
                payload: rawPayload,
              })

              scheduleSnapshotRefresh(false)
            }
          )
        }

        channel.subscribe((subStatus: string) => {
          if (disposed) return
          if (subStatus === 'SUBSCRIBED') {
            const wasReconnect = hasConnectedOnce
            hasConnectedOnce = true
            reconnectAttempt = 0
            setStatus('connected')
            if (wasReconnect) {
              // Fetch fresh authoritative snapshot to reconcile any missed events while disconnected
              scheduleSnapshotRefresh(true)
            }
          } else if (
            subStatus === 'CHANNEL_ERROR' ||
            subStatus === 'TIMED_OUT' ||
            subStatus === 'CLOSED'
          ) {
            setStatus('reconnecting')
            const backoffMs = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt))
            reconnectAttempt += 1
            if (reconnectTimer) clearTimeout(reconnectTimer)
            reconnectTimer = setTimeout(() => {
              if (!disposed) void connect()
            }, backoffMs)
          }
        })
      } catch {
        if (disposed) return
        setStatus('error')
        const backoffMs = Math.min(30_000, 1500 * Math.pow(2, reconnectAttempt))
        reconnectAttempt += 1
        if (reconnectTimer) clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => {
          if (!disposed) void connect()
        }, backoffMs)
      }
    }

    void connect()

    // Keep short-lived admin_realtime_sessions row renewed every 10 minutes
    sessionRenewTimer = setInterval(() => {
      if (disposed) return
      void fetch('/api/admin/ai-usage/realtime-session', { method: 'POST' }).catch(() => {})
    }, 10 * 60_000)

    const onOnline = () => {
      if (!disposed) void connect()
    }
    window.addEventListener('online', onOnline)

    return () => {
      disposed = true
      window.removeEventListener('online', onOnline)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (debounceTimer) clearTimeout(debounceTimer)
      if (sessionRenewTimer) clearInterval(sessionRenewTimer)
      void cleanupChannel()
    }
  }, [enabled])

  return {
    connectionStatus: status,
    lastEventAt,
    eventsReceived,
  }
}
