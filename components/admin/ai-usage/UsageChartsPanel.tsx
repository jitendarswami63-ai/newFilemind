'use client'

import React, { useState } from 'react'
import { BarChart3, Cpu, Layers, PieChart, Sparkles } from 'lucide-react'
import type { GroupedUsageMetric, TimeBucketPoint } from './types'
import {
  formatCompactTokens,
  formatFeatureLabel,
  formatInr,
  formatUsd,
} from './formatters'

interface UsageChartsPanelProps {
  timeSeries: TimeBucketPoint[]
  byModel: GroupedUsageMetric[]
  byFeature: GroupedUsageMetric[]
  byPlan: GroupedUsageMetric[]
  showInr: boolean
}

export function UsageChartsPanel({
  timeSeries,
  byModel,
  byFeature,
  byPlan,
  showInr,
}: UsageChartsPanelProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [chartMode, setChartMode] = useState<'tokens' | 'cost'>('tokens')

  const maxTokenBucket = Math.max(
    1,
    ...timeSeries.map(
      (pt) => pt.inputTokens + pt.outputTokens + pt.embeddingTokens + pt.thinkingTokens
    )
  )
  const maxCostBucket = Math.max(
    0.0001,
    ...timeSeries.map((pt) => (showInr ? pt.estimatedCostInr : pt.estimatedCostUsd))
  )

  const hoveredPoint = hoveredIdx !== null ? timeSeries[hoveredIdx] ?? null : null

  const totalModelTokens = Math.max(1, byModel.reduce((s, r) => s + r.totalTokens, 0))
  const totalFeatureCost = Math.max(
    0.000001,
    byFeature.reduce((s, r) => s + r.estimatedCostUsd, 0)
  )
  const totalPlanCost = Math.max(
    0.000001,
    byPlan.reduce((s, r) => s + r.estimatedCostUsd, 0)
  )

  return (
    <div className="space-y-6">
      {/* Main Time-Series Consumption & Expenditure Chart */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-6 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#E5DED1] pb-4">
          <div>
            <h3 className="font-bold text-sm text-[#292720] flex items-center gap-2">
              <BarChart3 className="h-4 w-4 text-[#9C7D47]" />
              {chartMode === 'tokens'
                ? 'Input vs Output vs Embedding Token Consumption Over Time'
                : 'Estimated AI Expenditure Over Time'}
            </h3>
            <p className="text-[11px] text-[#777064]">
              Hover any time bucket to inspect exact token splits, requests, errors, and cost estimates.
            </p>
          </div>
          <div className="inline-flex rounded-xl border border-[#E5DED1] bg-[#FAF6EE] p-1 self-start">
            <button
              type="button"
              onClick={() => setChartMode('tokens')}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition-all ${
                chartMode === 'tokens'
                  ? 'bg-[#292720] text-[#FAF6EE]'
                  : 'text-[#777064] hover:text-[#292720]'
              }`}
            >
              Tokens Over Time
            </button>
            <button
              type="button"
              onClick={() => setChartMode('cost')}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition-all ${
                chartMode === 'cost'
                  ? 'bg-[#292720] text-[#FAF6EE]'
                  : 'text-[#777064] hover:text-[#292720]'
              }`}
            >
              Cost Over Time
            </button>
          </div>
        </div>

        {/* Legend & Active Hover Readout */}
        <div className="flex flex-wrap items-center justify-between gap-3 text-[11px]">
          {chartMode === 'tokens' ? (
            <div className="flex flex-wrap items-center gap-4 text-[#5A5448]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-[#9C7D47]" /> Input Tokens
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-[#10B981]" /> Output Tokens
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-[#6366F1]" /> Embedding Tokens
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-[#F59E0B]" /> Thinking Tokens
              </span>
            </div>
          ) : (
            <div className="text-[#5A5448]">
              Estimated Cost Trend ({showInr ? 'INR (₹) converted' : 'USD ($)'})
            </div>
          )}

          {hoveredPoint && (
            <div className="px-3 py-1.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-[#292720] font-medium flex flex-wrap items-center gap-3">
              <span className="font-bold">{hoveredPoint.label}</span>
              <span>In: {formatCompactTokens(hoveredPoint.inputTokens)}</span>
              <span>Out: {formatCompactTokens(hoveredPoint.outputTokens)}</span>
              <span>Emb: {formatCompactTokens(hoveredPoint.embeddingTokens)}</span>
              <span>Reqs: {hoveredPoint.requests}</span>
              <span>
                Est: {formatUsd(hoveredPoint.estimatedCostUsd)}
                {showInr ? ` (${formatInr(hoveredPoint.estimatedCostInr)})` : ''}
              </span>
            </div>
          )}
        </div>

        {timeSeries.length === 0 ? (
          <div className="h-52 flex items-center justify-center rounded-xl border border-dashed border-[#E5DED1] bg-[#FAF6EE]/50 text-xs text-[#777064]">
            No settled AI telemetry buckets in the selected time filter yet.
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            <div className="min-w-[520px]">
              <svg
                viewBox="0 0 800 220"
                className="w-full h-56 overflow-visible"
                role="img"
                aria-label="AI Usage Time Series Chart"
              >
                {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                  const y = 185 - frac * 155
                  const labelVal =
                    chartMode === 'tokens'
                      ? formatCompactTokens(maxTokenBucket * frac)
                      : showInr
                        ? formatInr(maxCostBucket * frac)
                        : formatUsd(maxCostBucket * frac)
                  return (
                    <g key={frac}>
                      <line
                        x1={56}
                        y1={y}
                        x2={790}
                        y2={y}
                        stroke="#E5DED1"
                        strokeDasharray="3 3"
                        strokeWidth={1}
                      />
                      <text
                        x={50}
                        y={y + 3}
                        textAnchor="end"
                        className="fill-[#777064] text-[10px]"
                      >
                        {labelVal}
                      </text>
                    </g>
                  )
                })}

                {timeSeries.map((pt, idx) => {
                  const plotWidth = 720
                  const slotWidth = plotWidth / Math.max(1, timeSeries.length)
                  const barWidth = Math.max(6, Math.min(34, slotWidth * 0.68))
                  const x = 62 + idx * slotWidth + (slotWidth - barWidth) / 2

                  if (chartMode === 'cost') {
                    const val = showInr ? pt.estimatedCostInr : pt.estimatedCostUsd
                    const h = Math.max(val > 0 ? 3 : 0, (val / maxCostBucket) * 155)
                    const y = 185 - h
                    return (
                      <g
                        key={pt.bucketKey}
                        onMouseEnter={() => setHoveredIdx(idx)}
                        onMouseLeave={() => setHoveredIdx(null)}
                        className="cursor-pointer"
                      >
                        <rect
                          x={x}
                          y={y}
                          width={barWidth}
                          height={h}
                          rx={4}
                          fill={hoveredIdx === idx ? '#292720' : '#9C7D47'}
                        />
                        {idx % Math.max(1, Math.ceil(timeSeries.length / 8)) === 0 && (
                          <text
                            x={x + barWidth / 2}
                            y={204}
                            textAnchor="middle"
                            className="fill-[#777064] text-[10px]"
                          >
                            {pt.label}
                          </text>
                        )}
                      </g>
                    )
                  }

                  const inputH = (pt.inputTokens / maxTokenBucket) * 155
                  const outputH = (pt.outputTokens / maxTokenBucket) * 155
                  const embH = (pt.embeddingTokens / maxTokenBucket) * 155
                  const thinkH = (pt.thinkingTokens / maxTokenBucket) * 155

                  let cursorY = 185
                  const segments = [
                    { h: inputH, color: '#9C7D47' },
                    { h: outputH, color: '#10B981' },
                    { h: embH, color: '#6366F1' },
                    { h: thinkH, color: '#F59E0B' },
                  ]

                  return (
                    <g
                      key={pt.bucketKey}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      className="cursor-pointer"
                    >
                      {hoveredIdx === idx && (
                        <rect
                          x={x - 3}
                          y={26}
                          width={barWidth + 6}
                          height={162}
                          rx={6}
                          fill="#9C7D47"
                          fillOpacity={0.08}
                        />
                      )}
                      {segments.map((seg, sIdx) => {
                        if (seg.h <= 0) return null
                        cursorY -= seg.h
                        return (
                          <rect
                            key={sIdx}
                            x={x}
                            y={cursorY}
                            width={barWidth}
                            height={Math.max(1.5, seg.h)}
                            fill={seg.color}
                            rx={sIdx === 3 ? 3 : 0}
                          />
                        )
                      })}
                      {idx % Math.max(1, Math.ceil(timeSeries.length / 8)) === 0 && (
                        <text
                          x={x + barWidth / 2}
                          y={204}
                          textAnchor="middle"
                          className="fill-[#777064] text-[10px]"
                        >
                          {pt.label}
                        </text>
                      )}
                    </g>
                  )
                })}
              </svg>
            </div>
          </div>
        )}
      </div>

      {/* Multi-Dimension Analytics Breakdown Grid: Model / Feature / Plan */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Usage by Model */}
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
          <div className="flex items-center justify-between border-b border-[#E5DED1] pb-3">
            <h4 className="font-bold text-xs text-[#292720] flex items-center gap-2 uppercase tracking-wider">
              <Cpu className="h-3.5 w-3.5 text-[#9C7D47]" /> Usage by Model
            </h4>
            <span className="text-[10px] text-[#777064]">{byModel.length} active</span>
          </div>
          {byModel.length === 0 ? (
            <p className="text-xs text-[#777064] py-6 text-center">No model usage recorded.</p>
          ) : (
            <div className="space-y-3">
              {byModel.slice(0, 7).map((item) => {
                const share = Math.round((item.totalTokens / totalModelTokens) * 100)
                return (
                  <div key={item.key} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-[#292720] truncate max-w-[180px]" title={item.key}>
                        {item.key}
                      </span>
                      <span className="font-bold text-[#9C7D47]">
                        {formatCompactTokens(item.totalTokens)} ({share}%)
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[#EFE9DC] overflow-hidden">
                      <div
                        className="h-full bg-[#9C7D47] rounded-full transition-all"
                        style={{ width: `${Math.max(4, share)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-[#777064]">
                      <span>{item.requests} calls • {item.fallbackCount} fallbacks</span>
                      <span>
                        {formatUsd(item.estimatedCostUsd)}
                        {showInr ? ` / ${formatInr(item.estimatedCostInr)}` : ''}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Usage by AI Feature */}
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
          <div className="flex items-center justify-between border-b border-[#E5DED1] pb-3">
            <h4 className="font-bold text-xs text-[#292720] flex items-center gap-2 uppercase tracking-wider">
              <Sparkles className="h-3.5 w-3.5 text-[#10B981]" /> Usage by AI Feature
            </h4>
            <span className="text-[10px] text-[#777064]">{byFeature.length} features</span>
          </div>
          {byFeature.length === 0 ? (
            <p className="text-xs text-[#777064] py-6 text-center">No feature usage recorded.</p>
          ) : (
            <div className="space-y-3">
              {byFeature.slice(0, 7).map((item) => {
                const costShare = Math.round((item.estimatedCostUsd / totalFeatureCost) * 100)
                return (
                  <div key={item.key} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-[#292720] truncate max-w-[180px]">
                        {formatFeatureLabel(item.key)}
                      </span>
                      <span className="font-bold text-[#10B981]">
                        {formatUsd(item.estimatedCostUsd)}
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[#EFE9DC] overflow-hidden">
                      <div
                        className="h-full bg-[#10B981] rounded-full transition-all"
                        style={{ width: `${Math.max(4, costShare)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-[#777064]">
                      <span>{item.requests} requests • {formatCompactTokens(item.totalTokens)} tok</span>
                      <span>{costShare}% of cost</span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Usage by Subscription Plan */}
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
          <div className="flex items-center justify-between border-b border-[#E5DED1] pb-3">
            <h4 className="font-bold text-xs text-[#292720] flex items-center gap-2 uppercase tracking-wider">
              <PieChart className="h-3.5 w-3.5 text-[#D4AF37]" /> Usage by Subscription Plan
            </h4>
            <Layers className="h-3.5 w-3.5 text-[#777064]" />
          </div>
          {byPlan.length === 0 ? (
            <p className="text-xs text-[#777064] py-6 text-center">No tier consumption recorded.</p>
          ) : (
            <div className="space-y-4">
              {byPlan.map((item) => {
                const share = Math.round((item.estimatedCostUsd / totalPlanCost) * 100)
                const tierColor =
                  item.key === 'elite'
                    ? 'bg-[#D4AF37]'
                    : item.key === 'pro'
                      ? 'bg-[#9C7D47]'
                      : 'bg-[#777064]'
                return (
                  <div
                    key={item.key}
                    className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-extrabold uppercase tracking-wider text-[#292720]">
                        {item.key} Plan
                      </span>
                      <span className="text-xs font-bold text-[#292720]">
                        {formatUsd(item.estimatedCostUsd)}
                        {showInr ? ` (${formatInr(item.estimatedCostInr)})` : ''}
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-[#E5DED1] overflow-hidden">
                      <div
                        className={`h-full rounded-full ${tierColor}`}
                        style={{ width: `${Math.max(4, share)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-[#777064]">
                      <span>{item.requests.toLocaleString()} requests</span>
                      <span>{formatCompactTokens(item.totalTokens)} tokens • {share}% cost</span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
