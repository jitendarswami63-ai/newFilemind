import { getTelemetryAdminClient } from './supabase-admin.ts'

export const ADMIN_AI_TELEMETRY_TOPIC = 'admin:ai-telemetry'

export type AdminAiRealtimeEventName =
  | 'request_started'
  | 'request_completed'
  | 'request_failed'
  | 'job_status_changed'
  | 'quota_updated'
  | 'provider_health_updated'
  | 'alert_triggered'
  | 'pricing_updated'

const FORBIDDEN_PAYLOAD_KEYS = new Set([
  'prompt',
  'systeminstruction',
  'system_instruction',
  'question',
  'answer',
  'extractedtext',
  'extracted_text',
  'documenttext',
  'document_text',
  'content',
  'apikey',
  'api_key',
  'secret',
  'authorization',
  'transcript',
  'history',
])

/**
 * Strips any accidental sensitive/content keys before broadcasting admin telemetry.
 */
export function sanitizeTelemetryBroadcastPayload(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (FORBIDDEN_PAYLOAD_KEYS.has(key.toLowerCase())) continue
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      sanitized[key] = sanitizeTelemetryBroadcastPayload(value as Record<string, unknown>)
    } else {
      sanitized[key] = value
    }
  }
  return sanitized
}

/**
 * Publishes an operational event to the private admin Supabase Realtime Broadcast channel
 * via stateless REST (`httpSend`) and cleans up the ephemeral channel handle.
 * Non-blocking and best-effort: telemetry publish issues never throw to AI request callers.
 */
export async function broadcastAdminAiEvent(
  event: AdminAiRealtimeEventName,
  payload: Record<string, unknown>
): Promise<boolean> {
  const admin = getTelemetryAdminClient()
  if (!admin) return false

  let channel: ReturnType<typeof admin.channel> | null = null
  try {
    channel = admin.channel(ADMIN_AI_TELEMETRY_TOPIC, {
      config: {
        private: true,
        broadcast: { ack: false, self: false },
      },
    })

    const safePayload = sanitizeTelemetryBroadcastPayload({
      ...payload,
      event,
      emitted_at: new Date().toISOString(),
    })

    const result = await channel.httpSend(event, safePayload, { timeout: 3000 })
    return Boolean(result && 'success' in result && result.success)
  } catch (err) {
    console.warn(`[AI Realtime] Broadcast ${event} skipped:`, err instanceof Error ? err.message : err)
    return false
  } finally {
    if (channel) {
      try {
        await admin.removeChannel(channel)
      } catch {
        // Channel cleanup best-effort
      }
    }
  }
}
