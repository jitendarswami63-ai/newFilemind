'use client'

import React from 'react'
import {
  Activity,
  ArrowRight,
  Cpu,
  GitBranch,
  ShieldAlert,
} from 'lucide-react'
import type { EnhancedProviderMetric } from '@/lib/admin/ai-command-center-data'
import type { FallbackChainRecord } from '@/lib/admin/ai-command-center-core'
import { formatCompactTokens, formatFeatureLabel, formatShortTime, formatUsd } from './formatters'

interface ProviderCommandPanelProps {
  providers: EnhancedProviderMetric[]
  fallbackChains: FallbackChainRecord[]
  totalFallbackChains: number
}

function statusBadgeCls(status: EnhancedProviderMetric['status']) {
  switch (status) {
    case 'healthy':
      return 'bg-emerald-50 border-emerald-200 text-emerald-700'
    case 'degraded':
      return 'bg-amber-50 border-amber-300 text-amber-800'
    case 'recovering':
      return 'bg-sky-50 border-sky-200 text-sky-700'
    case 'unavailable':
      return 'bg-red-50 border-red-200 text-red-700'
    default:
      return 'bg-[#FAF6EE] border-[#E5DED1] text-[#777064]'
  }
}

export function ProviderCommandPanel({
  providers,
  fallbackChains,
  totalFallbackChains,
}: ProviderCommandPanelProps) {
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {providers.map((p) => (
          <div
            key={p.provider}
            className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-[#9C7D47]" />
                <span className="text-sm font-extrabold uppercase text-[#292720]">
                  {p.provider === 'nvidia' ? 'NVIDIA NIM' : p.provider}
                </span>
              </div>
              <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase border ${statusBadgeCls(p.status)}`}>
                {p.status}
              </span>
            </div>

            {p.circuitBreakerOpen && (
              <div className="p-2 rounded-xl bg-red-50 border border-red-200 text-[10px] font-bold text-red-700 flex items-center gap-1.5">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                Circuit Breaker OPEN — traffic failing over automatically
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="p-2.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
                <div className="text-[9px] font-bold uppercase text-[#777064]">Success / Failed</div>
                <div className="font-extrabold text-[#292720] mt-0.5">
                  <span className="text-emerald-700">{p.successCount}</span> /{' '}
                  <span className="text-red-600">{p.failedCount}</span>
                </div>
                <div className="text-[10px] text-[#777064]">
                  {p.successPct != null ? `${p.successPct}% ok` : 'No traffic'}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
                <div className="text-[9px] font-bold uppercase text-[#777064]">Timeouts / 429 / 5xx</div>
                <div className="font-extrabold text-[#292720] mt-0.5">
                  {p.timeoutCount} / {p.quotaErrors429} / {p.serverErrors5xx}
                </div>
                <div className="text-[10px] text-[#777064]">
                  Retries: {p.retryCount} • Fallbacks: {p.fallbackCount}
                </div>
              </div>
            </div>

            {/* Latency Percentiles */}
            <div className="p-2.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] space-y-1">
              <div className="text-[9px] font-bold uppercase text-[#777064]">
                Latency Percentiles (n={p.latency.samples})
              </div>
              <div className="grid grid-cols-5 gap-1 text-[10px]">
                {[
                  ['Avg', p.latency.avgMs],
                  ['P50', p.latency.p50Ms],
                  ['P90', p.latency.p90Ms],
                  ['P95', p.latency.p95Ms],
                  ['P99', p.latency.p99Ms],
                ].map(([lbl, val]) => (
                  <div key={String(lbl)}>
                    <span className="text-[#777064] block">{lbl}</span>
                    <span className="font-bold text-[#292720]">
                      {val != null ? `${val}ms` : '—'}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#777064] border-t border-[#E5DED1] pt-2">
              <span>Tokens: <strong className="text-[#292720]">{formatCompactTokens(p.totalTokens)}</strong></span>
              <span>Est. Cost: <strong className="text-[#292720]">{formatUsd(p.estimatedCostUsd)}</strong></span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#777064]">
              <span>Last ok: {p.lastSuccessAt ? formatShortTime(p.lastSuccessAt) : '—'}</span>
              <span>Last err: {p.lastErrorAt ? formatShortTime(p.lastErrorAt) : '—'}</span>
            </div>
          </div>
        ))}
      </div>

      {/* Unified Provider Fallback & Retry Chains */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3">
        <div className="flex items-center justify-between border-b border-[#E5DED1] pb-2.5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-[#9C7D47]" />
            Provider Fallback & Retry Chains ({totalFallbackChains})
          </h3>
          <span className="text-[10px] text-[#777064]">
            Failed attempts are always preserved alongside successful failovers
          </span>
        </div>

        {fallbackChains.length === 0 ? (
          <div className="py-8 text-center text-xs text-[#777064] flex flex-col items-center gap-2">
            <Activity className="h-5 w-5 text-[#C5A878]" />
            No retries or cross-provider fallbacks recorded in the selected window.
          </div>
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
            {fallbackChains.map((chain) => (
              <div
                key={chain.requestId}
                className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] space-y-1.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 font-bold text-[#292720]">
                    <span>{formatFeatureLabel(chain.feature)}</span>
                    <span className="text-[10px] font-mono text-[#777064]">
                      ({chain.originalProvider})
                    </span>
                    <ArrowRight className="h-3 w-3 text-[#9C7D47]" />
                    <span className="text-[10px] font-mono text-[#9C7D47]">
                      ({chain.finalProvider})
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[10px]">
                    <span className="px-2 py-0.5 rounded-full bg-white border border-[#E5DED1] font-semibold">
                      {chain.attemptCount} attempts
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full font-bold uppercase ${
                        chain.finalStatus === 'completed'
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-red-100 text-red-700'
                      }`}
                    >
                      {chain.finalStatus}
                    </span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[10px] text-[#777064]">
                  <span>Total: {chain.totalDurationMs != null ? `${chain.totalDurationMs}ms` : '—'}</span>
                  {chain.failureLatencyMs != null && <span>Fail latency: {chain.failureLatencyMs}ms</span>}
                  {chain.additionalFallbackCostUsd > 0 && (
                    <span>Fallback cost: +{formatUsd(chain.additionalFallbackCostUsd)}</span>
                  )}
                  <span>{formatShortTime(chain.startedAt)}</span>
                </div>
                {chain.failureReason && (
                  <div className="text-[10px] text-red-700 truncate">
                    Failure: {chain.failureReason}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
