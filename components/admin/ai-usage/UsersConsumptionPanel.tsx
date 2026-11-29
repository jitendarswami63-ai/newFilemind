'use client'

import React from 'react'
import { ArrowUpDown, ChevronLeft, ChevronRight, Search, SlidersHorizontal, UserCheck } from 'lucide-react'
import type { AiUsageUserConsumptionRow } from './types'
import {
  formatCompactTokens,
  formatInr,
  formatShortTime,
  formatUsd,
} from './formatters'

interface UsersConsumptionPanelProps {
  users: AiUsageUserConsumptionRow[]
  total: number
  page: number
  totalPages: number
  loading: boolean
  search: string
  sort: string
  showInr: boolean
  onSearchChange: (val: string) => void
  onSortChange: (val: string) => void
  onPageChange: (page: number) => void
  onSelectUser: (userId: string) => void
}

export function UsersConsumptionPanel({
  users,
  total,
  page,
  totalPages,
  loading,
  search,
  sort,
  showInr,
  onSearchChange,
  onSortChange,
  onPageChange,
  onSelectUser,
}: UsersConsumptionPanelProps) {
  return (
    <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-6 shadow-2xs space-y-4">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-[#E5DED1] pb-4">
        <div>
          <h3 className="font-bold text-sm text-[#292720] flex items-center gap-2">
            <UserCheck className="h-4 w-4 text-[#9C7D47]" />
            Individual User AI Consumption & Allowance Matrix ({total})
          </h3>
          <p className="text-xs text-[#777064]">
            Click any user row to open their full 30-day AI usage profile and configure custom limits.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-[#777064] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search name, email, or UUID..."
              className="pl-8 pr-3 py-1.5 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] text-xs text-[#292720] w-60"
            />
          </div>

          <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] text-xs">
            <ArrowUpDown className="h-3.5 w-3.5 text-[#9C7D47]" />
            <select
              value={sort}
              onChange={(e) => onSortChange(e.target.value)}
              className="bg-transparent text-xs font-semibold text-[#292720] focus:outline-none"
            >
              <option value="tokens_desc">Sort: Highest Tokens</option>
              <option value="cost_desc">Sort: Highest Cost</option>
              <option value="requests_desc">Sort: Most Requests</option>
              <option value="usage_pct_desc">Sort: Highest % Allowance</option>
              <option value="last_activity_desc">Sort: Recent Activity</option>
            </select>
          </div>
        </div>
      </div>

      <div className="overflow-x-auto border border-[#E5DED1] rounded-xl">
        <table className="w-full text-left text-[11px] min-w-[1100px]">
          <thead className="bg-[#FAF6EE] border-b border-[#E5DED1] text-[#5A5448] font-bold">
            <tr>
              <th className="py-2.5 px-3">User</th>
              <th className="py-2.5 px-3">Plan</th>
              <th className="py-2.5 px-3">Requests</th>
              <th className="py-2.5 px-3">Input / Output</th>
              <th className="py-2.5 px-3">Embedding</th>
              <th className="py-2.5 px-3">Total Tokens</th>
              <th className="py-2.5 px-3">Token Limit</th>
              <th className="py-2.5 px-3">Remaining</th>
              <th className="py-2.5 px-3">Allowance %</th>
              <th className="py-2.5 px-3">Est. AI Cost</th>
              <th className="py-2.5 px-3">Last AI Activity</th>
              <th className="py-2.5 px-3">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#EFE9DC]">
            {loading ? (
              <tr>
                <td colSpan={12} className="py-10 text-center text-xs text-[#777064]">
                  Loading user AI consumption telemetry...
                </td>
              </tr>
            ) : users.length === 0 ? (
              <tr>
                <td colSpan={12} className="py-10 text-center text-xs text-[#777064]">
                  No users matched the current search or filter criteria.
                </td>
              </tr>
            ) : (
              users.map((u) => {
                const pctColor =
                  u.usagePct >= 100
                    ? 'text-red-700 bg-red-100'
                    : u.usagePct >= 90
                      ? 'text-amber-800 bg-amber-100'
                      : u.usagePct >= 75
                        ? 'text-[#9C7D47] bg-[#D4AF37]/20'
                        : 'text-emerald-700 bg-emerald-100'

                const statusBadge =
                  u.accountStatus === 'suspended'
                    ? 'bg-red-100 text-red-700'
                    : u.accountStatus === 'over_limit'
                      ? 'bg-amber-100 text-amber-800'
                      : 'bg-emerald-100 text-emerald-700'

                return (
                  <tr
                    key={u.userId}
                    onClick={() => onSelectUser(u.userId)}
                    className="hover:bg-[#FAF6EE] cursor-pointer transition-colors"
                  >
                    <td className="py-2.5 px-3 max-w-[210px]">
                      <div className="font-bold text-[#292720] truncate">{u.name}</div>
                      <div className="text-[10px] text-[#777064] truncate">{u.email}</div>
                      <div className="text-[9px] font-mono text-[#9C7D47] truncate">{u.userId}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <span className="px-2 py-0.5 rounded-full bg-[#EFE9DC] font-bold uppercase text-[10px] text-[#292720]">
                        {u.plan}
                      </span>
                      {u.hasCustomOverride && (
                        <div className="text-[9px] text-[#9C7D47] font-bold mt-0.5 flex items-center gap-0.5">
                          <SlidersHorizontal className="h-2.5 w-2.5" /> Custom
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-semibold text-[#292720]">
                      {u.totalRequests.toLocaleString()}
                      <div className="text-[10px] text-[#777064]">Today: {u.dailyRequests}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      {formatCompactTokens(u.inputTokens)} / {formatCompactTokens(u.outputTokens)}
                    </td>
                    <td className="py-2.5 px-3">{formatCompactTokens(u.embeddingTokens)}</td>
                    <td className="py-2.5 px-3 font-bold text-[#292720]">
                      {formatCompactTokens(u.totalTokens)}
                    </td>
                    <td className="py-2.5 px-3">
                      {u.configuredMonthlyTokenLimit !== null
                        ? `${formatCompactTokens(u.configuredMonthlyTokenLimit)}/mo`
                        : 'Unlimited'}
                    </td>
                    <td className="py-2.5 px-3">
                      {u.remainingAllowanceTokens !== null
                        ? formatCompactTokens(u.remainingAllowanceTokens)
                        : 'Unlimited'}
                    </td>
                    <td className="py-2.5 px-3">
                      <span className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${pctColor}`}>
                        {u.usagePct.toFixed(1)}%
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-bold text-[#9C7D47]">
                      {formatUsd(u.estimatedCostUsd)}
                      {showInr && (
                        <div className="text-[10px] font-normal text-[#777064]">
                          {formatInr(u.estimatedCostInr)}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-[#777064]">
                      {formatShortTime(u.lastAiActivityAt)}
                    </td>
                    <td className="py-2.5 px-3">
                      <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${statusBadge}`}>
                        {u.accountStatus.replace('_', ' ')}
                      </span>
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-[#777064]">
          <span>
            Page {page} of {totalPages}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => onPageChange(page - 1)}
              className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FAF6EE] disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => onPageChange(page + 1)}
              className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FAF6EE] disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
