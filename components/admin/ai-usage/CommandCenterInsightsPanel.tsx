'use client'

import React from 'react'
import {
  FileText,
  Gauge,
  IndianRupee,
  TrendingUp,
} from 'lucide-react'
import type { AiCommandCenterSnapshot } from '@/lib/admin/ai-command-center-data'
import { formatCompactTokens, formatFeatureLabel, formatInr, formatUsd } from './formatters'

interface CommandCenterInsightsPanelProps {
  snapshot: AiCommandCenterSnapshot
  showInr: boolean
}

export function CommandCenterInsightsPanel({
  snapshot,
  showInr,
}: CommandCenterInsightsPanelProps) {
  const { costIntelligence: ci, documentIntelligence: di, performance: perf } = snapshot
  const fmtMoney = (usd: number | null) => {
    if (usd === null) return 'N/A'
    return showInr ? `${formatUsd(usd)} (${formatInr(usd * ci.fxRateUsdToInr)})` : formatUsd(usd)
  }

  return (
    <div className="space-y-5">
      {/* Financial & Business Intelligence */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5DED1] pb-2.5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-2">
            <IndianRupee className="h-4 w-4 text-[#9C7D47]" />
            Cost & Subscription Margin Intelligence
          </h3>
          <span className="text-[10px] text-[#777064]">
            Verified payments: {ci.verifiedPaymentsCount} • Paying users: {ci.payingUsersCount}
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {[
            { label: 'Spend Today', value: fmtMoney(ci.spendTodayUsd) },
            { label: 'Spend This Week', value: fmtMoney(ci.spendWeekUsd) },
            { label: 'Spend This Month', value: fmtMoney(ci.spendMonthUsd) },
            { label: 'All-Time Est. Spend', value: fmtMoney(ci.spendAllTimeUsd) },
            { label: 'Projected Monthly', value: fmtMoney(ci.projectedMonthlySpendUsd) },
            { label: 'Cost / Request', value: fmtMoney(ci.costPerRequestUsd) },
            { label: 'Cost / Successful Op', value: fmtMoney(ci.costPerSuccessfulOpUsd) },
            { label: 'Cost / PDF Processed', value: fmtMoney(ci.costPerPdfProcessedUsd) },
            {
              label: 'Verified Rev (Month)',
              value: ci.verifiedRevenueMonthUsd > 0 ? fmtMoney(ci.verifiedRevenueMonthUsd) : '₹0 (No paid tx)',
            },
            {
              label: 'Est. Gross Margin',
              value:
                ci.estimatedGrossMarginPct != null
                  ? `${ci.estimatedGrossMarginPct}%`
                  : 'Unavailable (No Rev)',
            },
          ].map((c) => (
            <div key={c.label} className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
              <div className="text-[9px] font-bold uppercase text-[#777064]">{c.label}</div>
              <div className="text-xs font-extrabold text-[#292720] mt-1">{c.value}</div>
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {ci.planBreakdown.map((pb) => (
            <div key={pb.tier} className="p-3.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] space-y-1 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-extrabold uppercase text-[#292720]">{pb.tier} Plan</span>
                <span className="text-[10px] text-[#777064]">{pb.usersCount} users</span>
              </div>
              <div className="flex justify-between text-[11px]">
                <span className="text-[#777064]">Requests / Tokens</span>
                <span className="font-semibold text-[#292720]">
                  {pb.requests} / {formatCompactTokens(pb.totalTokens)}
                </span>
              </div>
              <div className="flex justify-between text-[11px]">
                <span className="text-[#777064]">Verified Revenue</span>
                <span className="font-semibold text-emerald-700">{formatInr(pb.estimatedRevenueInr)}</span>
              </div>
              <div className="flex justify-between text-[11px]">
                <span className="text-[#777064]">Est. AI Cost</span>
                <span className="font-semibold text-[#292720]">{formatInr(pb.estimatedCostInr)}</span>
              </div>
              <div className="flex justify-between text-[11px] border-t border-[#E5DED1] pt-1">
                <span className="text-[#777064]">Est. Margin</span>
                <span className={`font-bold ${pb.estimatedMarginInr < 0 ? 'text-red-700' : 'text-emerald-700'}`}>
                  {formatInr(pb.estimatedMarginInr)}
                </span>
              </div>
            </div>
          ))}
        </div>

        <div className="text-[10px] text-[#777064] flex items-center justify-between flex-wrap gap-2">
          <span>{ci.disclaimer}</span>
          {ci.unprofitableUsersCount > 0 && (
            <span className="text-amber-800 font-bold">
              ⚠ {ci.unprofitableUsersCount} user(s) exceeding monthly contribution estimate
            </span>
          )}
        </div>
      </div>

      {/* Document Processing Intelligence */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5DED1] pb-2.5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-2">
            <FileText className="h-4 w-4 text-[#9C7D47]" />
            Document Processing & Indexing Intelligence
          </h3>
          <span className="text-[10px] text-[#777064]">
            {di.totalPages.toLocaleString()} pages • {di.totalChunks.toLocaleString()} vector chunks
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5">
          {[
            ['Total Docs', di.totalDocuments],
            ['Completed', di.completedDocuments],
            ['Processing', di.processingDocuments],
            ['Failed', di.failedDocuments],
            ['OCR Rate', di.ocrSuccessRatePct != null ? `${di.ocrSuccessRatePct}%` : 'N/A'],
            ['Indexed Docs', di.indexedCompletedDocuments],
            ['Idx Pending', di.indexedPendingDocuments],
            ['Index Rate', di.indexingSuccessRatePct != null ? `${di.indexingSuccessRatePct}%` : 'N/A'],
          ].map(([lbl, val]) => (
            <div key={String(lbl)} className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
              <div className="text-[9px] font-bold uppercase text-[#777064]">{lbl}</div>
              <div className="text-sm font-extrabold text-[#292720] mt-0.5">{val}</div>
            </div>
          ))}
        </div>

        {di.topExpensiveDocuments.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead>
                <tr className="border-b border-[#E5DED1] text-[10px] uppercase text-[#777064]">
                  <th className="py-2 pr-3">Document</th>
                  <th className="py-2 px-2">Pages</th>
                  <th className="py-2 px-2">Status</th>
                  <th className="py-2 px-2">Index</th>
                  <th className="py-2 px-2 text-right">Ops</th>
                  <th className="py-2 px-2 text-right">Tokens</th>
                  <th className="py-2 px-2 text-right">Avg Latency</th>
                  <th className="py-2 pl-2 text-right">Est. Cost</th>
                </tr>
              </thead>
              <tbody>
                {di.topExpensiveDocuments.map((doc) => (
                  <tr key={doc.documentId} className="border-b border-[#EFE9DD]">
                    <td className="py-2 pr-3 font-semibold text-[#292720] truncate max-w-xs">{doc.filename}</td>
                    <td className="py-2 px-2 text-[#777064]">{doc.pageCount ?? '—'}</td>
                    <td className="py-2 px-2 uppercase text-[10px] font-bold">{doc.status}</td>
                    <td className="py-2 px-2 uppercase text-[10px] font-bold text-[#777064]">{doc.embeddingStatus}</td>
                    <td className="py-2 px-2 text-right">{doc.operations}</td>
                    <td className="py-2 px-2 text-right font-semibold">{formatCompactTokens(doc.totalTokens)}</td>
                    <td className="py-2 px-2 text-right text-[#777064]">
                      {doc.avgDurationMs != null ? `${doc.avgDurationMs}ms` : '—'}
                    </td>
                    <td className="py-2 pl-2 text-right font-bold text-[#9C7D47]">
                      {formatUsd(doc.estimatedCostUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Performance & Latency Percentile Intelligence */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5DED1] pb-2.5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-2">
            <Gauge className="h-4 w-4 text-[#9C7D47]" />
            Performance & Latency Percentiles by Feature
          </h3>
          <span className="text-[10px] text-[#777064] flex items-center gap-1">
            <TrendingUp className="h-3 w-3" /> n={perf.overallLatency.samples} samples
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5">
          {[
            ['Average', perf.overallLatency.avgMs],
            ['P50 Median', perf.overallLatency.p50Ms],
            ['P90', perf.overallLatency.p90Ms],
            ['P95', perf.overallLatency.p95Ms],
            ['P99', perf.overallLatency.p99Ms],
            ['Max', perf.overallLatency.maxMs],
          ].map(([lbl, val]) => (
            <div key={String(lbl)} className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
              <div className="text-[9px] font-bold uppercase text-[#777064]">{lbl}</div>
              <div className="text-sm font-extrabold text-[#292720] mt-0.5">
                {val != null ? `${val} ms` : 'N/A'}
              </div>
            </div>
          ))}
        </div>

        {perf.byFeatureLatency.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead>
                <tr className="border-b border-[#E5DED1] text-[10px] uppercase text-[#777064]">
                  <th className="py-2 pr-3">AI Feature</th>
                  <th className="py-2 px-2 text-right">Samples</th>
                  <th className="py-2 px-2 text-right">Avg</th>
                  <th className="py-2 px-2 text-right">P50</th>
                  <th className="py-2 px-2 text-right">P90</th>
                  <th className="py-2 px-2 text-right">P95</th>
                  <th className="py-2 px-2 text-right">P99</th>
                  <th className="py-2 pl-2 text-right">Max</th>
                </tr>
              </thead>
              <tbody>
                {perf.byFeatureLatency.map((f) => (
                  <tr key={f.feature} className="border-b border-[#EFE9DD]">
                    <td className="py-2 pr-3 font-semibold text-[#292720]">{formatFeatureLabel(f.feature)}</td>
                    <td className="py-2 px-2 text-right text-[#777064]">{f.latency.samples}</td>
                    <td className="py-2 px-2 text-right">{f.latency.avgMs != null ? `${f.latency.avgMs}ms` : '—'}</td>
                    <td className="py-2 px-2 text-right">{f.latency.p50Ms != null ? `${f.latency.p50Ms}ms` : '—'}</td>
                    <td className="py-2 px-2 text-right">{f.latency.p90Ms != null ? `${f.latency.p90Ms}ms` : '—'}</td>
                    <td className="py-2 px-2 text-right font-bold text-[#9C7D47]">{f.latency.p95Ms != null ? `${f.latency.p95Ms}ms` : '—'}</td>
                    <td className="py-2 px-2 text-right">{f.latency.p99Ms != null ? `${f.latency.p99Ms}ms` : '—'}</td>
                    <td className="py-2 pl-2 text-right text-[#777064]">{f.latency.maxMs != null ? `${f.latency.maxMs}ms` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[10px] text-[#777064]">{perf.cacheHitRateNote}</p>
      </div>
    </div>
  )
}
