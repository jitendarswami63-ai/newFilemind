'use client'

import React, { useState, useEffect, useMemo } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import {
  Crown,
  Plus,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Loader2,
  Trash2,
  Receipt,
  CreditCard,
  Search,
  Copy,
  Check,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  Clock,
  X,
  ExternalLink,
  HardDrive,
} from 'lucide-react'
import type { AdminPaymentTransaction } from '@/lib/admin/types'
import { PaymentDetailsModal } from '@/components/settings/PaymentDetailsModal'
import { formatINR } from '@/lib/subscription/plans'
import {
  resolveGrantStatus,
  getRemainingDays,
  formatUtcExpiryDate,
  type EffectiveGrantStatus,
} from '@/lib/subscription/grant-status'

interface GrantRecord {
  id: string
  user_id: string
  user_email: string
  granted_by_email: string
  tier: 'pro' | 'elite'
  duration_days: number | null
  starts_at: string
  expires_at: string | null
  reason: string
  status: 'active' | 'revoked' | 'expired'
  created_at: string
}

type PaymentStatusCategory = 'succeeded' | 'pending' | 'failed'

function classifyPaymentStatus(rawStatus?: string): PaymentStatusCategory {
  const s = String(rawStatus || '').trim().toLowerCase()
  if (s === 'captured' || s === 'paid' || s === 'completed' || s === 'succeeded' || s === 'success') {
    return 'succeeded'
  }
  if (s === 'failed' || s === 'refunded' || s === 'cancelled' || s === 'error') {
    return 'failed'
  }
  if (s === 'pending' || s === 'created' || s === 'authorized') {
    return 'pending'
  }
  return 'succeeded'
}

function formatShortDate(dateStr?: string): string {
  if (!dateStr) return 'N/A'
  const d = new Date(dateStr)
  if (Number.isNaN(d.getTime())) return 'N/A'
  return d.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

function formatFullTimestamp(dateStr?: string): string {
  if (!dateStr) return 'N/A'
  const d = new Date(dateStr)
  if (Number.isNaN(d.getTime())) return 'N/A'
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

const PAGE_SIZE = 10

export default function AdminSubscriptionsPage() {
  const searchParams = useSearchParams()
  const prefillEmail = searchParams.get('grantEmail') || ''

  const [activeTab, setActiveTab] = useState<'payments' | 'grants'>('payments')
  const [grants, setGrants] = useState<GrantRecord[]>([])
  const [totalGrants, setTotalGrants] = useState(0)
  const [grantStatusFilter, setGrantStatusFilter] = useState<'all' | EffectiveGrantStatus>('all')
  const [isLoadingGrants, setIsLoadingGrants] = useState(true)
  const [showGrantModal, setShowGrantModal] = useState(Boolean(prefillEmail))

  const [payments, setPayments] = useState<AdminPaymentTransaction[]>([])
  const [loadingPayments, setLoadingPayments] = useState(true)
  const [searchQuery, setSearchQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | 'subscription' | 'storage_pack'>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | PaymentStatusCategory>('all')
  const [currentPage, setCurrentPage] = useState(1)
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)
  const [drawerPayment, setDrawerPayment] = useState<AdminPaymentTransaction | null>(null)
  const [selectedInvoice, setSelectedInvoice] = useState<AdminPaymentTransaction | null>(null)
  const [copiedField, setCopiedField] = useState<string | null>(null)

  const [targetEmail, setTargetEmail] = useState(prefillEmail)
  const [tier, setTier] = useState<'pro' | 'elite'>('pro')
  const [durationDays, setDurationDays] = useState<string>('30')
  const [reason, setReason] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null)

  const fetchGrants = async () => {
    setIsLoadingGrants(true)
    try {
      const res = await fetch('/api/admin/subscriptions')
      const data = await res.json()
      if (data && !data.error) {
        setGrants(data.grants || [])
        setTotalGrants(data.total || 0)
      }
    } catch {
    } finally {
      setIsLoadingGrants(false)
    }
  }

  const fetchPayments = async () => {
    setLoadingPayments(true)
    try {
      const res = await fetch('/api/admin/payments')
      const data = await res.json()
      if (data?.success && Array.isArray(data?.payments)) {
        setPayments(data.payments)
      }
    } catch {
    } finally {
      setLoadingPayments(false)
    }
  }

  const refreshAll = () => {
    void fetchPayments()
    void fetchGrants()
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchGrants()
      void fetchPayments()
    }, 0)
    return () => clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (!drawerPayment) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerPayment(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [drawerPayment])

  const handleCopy = (text: string, field: string) => {
    if (!text) return
    navigator.clipboard.writeText(text)
    setCopiedField(field)
    setTimeout(() => setCopiedField(null), 1800)
  }

  const handleGrantSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!targetEmail.trim()) {
      setMessage({ text: 'Please enter target user email', type: 'error' })
      return
    }

    setIsSubmitting(true)
    setMessage(null)

    try {
      const days = durationDays === 'lifetime' ? null : parseInt(durationDays, 10)
      const res = await fetch('/api/admin/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetEmail: targetEmail.trim(),
          tier,
          durationDays: days,
          reason: reason.trim() || 'Manual administrative access grant',
        }),
      })

      const result = await res.json()
      if (result.success) {
        setMessage({ text: result.message, type: 'success' })
        setShowGrantModal(false)
        setTargetEmail('')
        setReason('')
        await fetchGrants()
      } else {
        setMessage({ text: result.error || 'Failed to grant subscription', type: 'error' })
      }
    } catch {
      setMessage({ text: 'Error submitting grant', type: 'error' })
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleRevoke = async (grant: GrantRecord) => {
    if (!confirm(`Revoke ${grant.tier.toUpperCase()} access for ${grant.user_email}?`)) {
      return
    }

    try {
      const res = await fetch('/api/admin/subscriptions', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetUserId: grant.user_id,
          targetUserEmail: grant.user_email,
          grantId: grant.id,
          reason: 'Revoked by admin via subscriptions manager',
        }),
      })

      const result = await res.json()
      if (result.success) {
        setMessage({ text: 'Access revoked successfully', type: 'success' })
        await fetchGrants()
      } else {
        setMessage({ text: result.error || 'Failed to revoke access', type: 'error' })
      }
    } catch {
      setMessage({ text: 'Error revoking access', type: 'error' })
    }
  }

  const totalRevenue = useMemo(() => {
    return payments.reduce((acc, p) => {
      return classifyPaymentStatus(p.status) === 'succeeded' ? acc + (Number(p.amountINR) || 0) : acc
    }, 0)
  }, [payments])

  const pendingPaymentsCount = useMemo(() => {
    return payments.filter((p) => classifyPaymentStatus(p.status) === 'pending').length
  }, [payments])

  const normalizedGrants = useMemo(() => {
    return grants.map((g) => {
      const effectiveStatus = resolveGrantStatus({
        status: g.status,
        expiresAt: g.expires_at,
        durationDays: g.duration_days,
      })
      const remainingDays = effectiveStatus === 'active' ? getRemainingDays(g.expires_at) : null
      return { ...g, effectiveStatus, remainingDays }
    })
  }, [grants])

  const activeSubscriptionsCount = useMemo(() => {
    const activeGrants = normalizedGrants.filter((g) => g.effectiveStatus === 'active').length
    const paidSubs = payments.filter(
      (p) => (p.type === 'subscription' || Boolean(p.planTier)) && classifyPaymentStatus(p.status) === 'succeeded'
    ).length
    return paidSubs + activeGrants
  }, [payments, normalizedGrants])

  const filteredPayments = useMemo(() => {
    const q = searchQuery.toLowerCase().trim()
    return payments.filter((p) => {
      const isSub = p.type === 'subscription' || Boolean(p.planTier)
      if (typeFilter === 'subscription' && !isSub) return false
      if (typeFilter === 'storage_pack' && isSub) return false
      if (statusFilter !== 'all' && classifyPaymentStatus(p.status) !== statusFilter) return false
      if (!q) return true
      return (
        p.userEmail.toLowerCase().includes(q) ||
        p.userName.toLowerCase().includes(q) ||
        (p.paymentId && p.paymentId.toLowerCase().includes(q)) ||
        (p.orderId && p.orderId.toLowerCase().includes(q)) ||
        (p.packName && p.packName.toLowerCase().includes(q)) ||
        (p.planName && p.planName.toLowerCase().includes(q))
      )
    })
  }, [payments, searchQuery, typeFilter, statusFilter])

  const totalPages = Math.max(1, Math.ceil(filteredPayments.length / PAGE_SIZE))
  const safePage = Math.min(currentPage, totalPages)
  const pagedPayments = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE
    return filteredPayments.slice(start, start + PAGE_SIZE)
  }, [filteredPayments, safePage])

  const grantCounts = useMemo(() => {
    return {
      all: normalizedGrants.length,
      active: normalizedGrants.filter((g) => g.effectiveStatus === 'active').length,
      expired: normalizedGrants.filter((g) => g.effectiveStatus === 'expired').length,
      revoked: normalizedGrants.filter((g) => g.effectiveStatus === 'revoked').length,
    }
  }, [normalizedGrants])

  const filteredGrants = useMemo(() => {
    if (grantStatusFilter === 'all') return normalizedGrants
    return normalizedGrants.filter((g) => g.effectiveStatus === grantStatusFilter)
  }, [normalizedGrants, grantStatusFilter])

  const renderStatusBadge = (rawStatus?: string) => {
    const cat = classifyPaymentStatus(rawStatus)
    const label = rawStatus ? rawStatus.charAt(0).toUpperCase() + rawStatus.slice(1).toLowerCase() : 'Paid'
    if (cat === 'succeeded') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-800 border border-emerald-500/20 text-[11px] font-semibold">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          {label}
        </span>
      )
    }
    if (cat === 'pending') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-800 border border-amber-500/25 text-[11px] font-semibold">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
          {label}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/10 text-red-800 border border-red-500/25 text-[11px] font-semibold">
        <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
        {label}
      </span>
    )
  }

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-[#E5DED1]">
        <div>
          <h1 className="text-2xl font-bold text-[#292720] tracking-tight">
            Subscriptions & Invoices
          </h1>
          <p className="text-sm text-[#777064] mt-0.5">
            Monitor revenue, review customer payments, and inspect full transaction details.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={refreshAll}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5DED1] bg-[#FFFCF5] hover:bg-[#FAF5EC] text-xs font-semibold text-[#292720] transition-colors cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-[#777064] ${loadingPayments || isLoadingGrants ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={() => setShowGrantModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#9C7D47] hover:bg-[#856837] text-xs font-semibold text-[#FFFCF5] shadow-xs transition-colors cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Grant Access</span>
          </button>
        </div>
      </div>

      {/* Compact Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-4 shadow-2xs">
          <div className="flex items-center justify-between text-[#777064] mb-1.5">
            <span className="text-xs font-medium">Total Transactions</span>
            <Receipt className="h-4 w-4 text-[#9C7D47]" />
          </div>
          <div className="text-2xl font-bold text-[#292720] tabular-nums">{payments.length}</div>
        </div>

        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-4 shadow-2xs">
          <div className="flex items-center justify-between text-[#777064] mb-1.5">
            <span className="text-xs font-medium">Total Revenue</span>
            <CreditCard className="h-4 w-4 text-[#9C7D47]" />
          </div>
          <div className="text-2xl font-bold text-[#292720] tabular-nums">{formatINR(totalRevenue)}</div>
        </div>

        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-4 shadow-2xs">
          <div className="flex items-center justify-between text-[#777064] mb-1.5">
            <span className="text-xs font-medium">Active Subscriptions</span>
            <Crown className="h-4 w-4 text-[#9C7D47]" />
          </div>
          <div className="text-2xl font-bold text-[#292720] tabular-nums">{activeSubscriptionsCount}</div>
        </div>

        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-4 shadow-2xs">
          <div className="flex items-center justify-between text-[#777064] mb-1.5">
            <span className="text-xs font-medium">Pending Payments</span>
            <Clock className="h-4 w-4 text-[#9C7D47]" />
          </div>
          <div className="text-2xl font-bold text-[#292720] tabular-nums">{pendingPaymentsCount}</div>
        </div>
      </div>

      {/* Section Switcher */}
      <div className="flex items-center gap-2 border-b border-[#E5DED1] pb-2">
        <button
          type="button"
          onClick={() => setActiveTab('payments')}
          className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
            activeTab === 'payments'
              ? 'bg-[#292720] text-[#FFFCF5] shadow-2xs'
              : 'text-[#777064] hover:text-[#292720] hover:bg-[#FAF5EC]'
          }`}
        >
          <Receipt className="h-3.5 w-3.5" />
          <span>Transactions</span>
          <span className={`px-1.5 py-0.5 rounded-full text-[10px] ${activeTab === 'payments' ? 'bg-white/15' : 'bg-[#E5DED1]/70'}`}>
            {payments.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('grants')}
          className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
            activeTab === 'grants'
              ? 'bg-[#292720] text-[#FFFCF5] shadow-2xs'
              : 'text-[#777064] hover:text-[#292720] hover:bg-[#FAF5EC]'
          }`}
        >
          <Crown className="h-3.5 w-3.5" />
          <span>Manual Access Grants</span>
          <span className={`px-1.5 py-0.5 rounded-full text-[10px] ${activeTab === 'grants' ? 'bg-white/15' : 'bg-[#E5DED1]/70'}`}>
            {grants.length}
          </span>
        </button>
      </div>

      {message && (
        <div
          className={`p-3 rounded-xl text-xs font-medium flex items-center justify-between ${
            message.type === 'success'
              ? 'bg-emerald-500/10 text-emerald-800 border border-emerald-500/25'
              : 'bg-red-500/10 text-red-800 border border-red-500/25'
          }`}
        >
          <span>{message.text}</span>
          <button onClick={() => setMessage(null)} className="opacity-60 hover:opacity-100 font-bold cursor-pointer">
            ✕
          </button>
        </div>
      )}

      {activeTab === 'payments' ? (
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl shadow-2xs overflow-hidden">
          {/* Toolbar: Search & Filters */}
          <div className="p-4 border-b border-[#E5DED1] flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="h-3.5 w-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#777064]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value)
                  setCurrentPage(1)
                }}
                placeholder="Search customer, email, item, or ID..."
                className="w-full text-xs pl-8 pr-3 py-2 rounded-xl border border-[#E5DED1] bg-[#FAF5EC] text-[#292720] placeholder-[#777064]/80 focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/20"
              />
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <select
                value={typeFilter}
                onChange={(e) => {
                  setTypeFilter(e.target.value as 'all' | 'subscription' | 'storage_pack')
                  setCurrentPage(1)
                }}
                aria-label="Filter by payment type"
                className="text-xs px-3 py-1.5 rounded-xl border border-[#E5DED1] bg-[#FAF5EC] text-[#292720] font-medium focus:outline-none focus:border-[#9C7D47] cursor-pointer"
              >
                <option value="all">All Types</option>
                <option value="subscription">Subscriptions</option>
                <option value="storage_pack">Storage Packs</option>
              </select>

              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as 'all' | PaymentStatusCategory)
                  setCurrentPage(1)
                }}
                aria-label="Filter by payment status"
                className="text-xs px-3 py-1.5 rounded-xl border border-[#E5DED1] bg-[#FAF5EC] text-[#292720] font-medium focus:outline-none focus:border-[#9C7D47] cursor-pointer"
              >
                <option value="all">All Statuses</option>
                <option value="succeeded">Succeeded</option>
                <option value="pending">Pending</option>
                <option value="failed">Failed</option>
              </select>
            </div>
          </div>

          {loadingPayments ? (
            <div className="p-14 flex flex-col items-center justify-center gap-3">
              <Loader2 className="h-5 w-5 text-[#9C7D47] animate-spin" />
              <p className="text-xs text-[#777064]">Loading transactions...</p>
            </div>
          ) : filteredPayments.length === 0 ? (
            <div className="p-14 text-center space-y-2">
              <Receipt className="h-8 w-8 text-[#A8A49B] mx-auto" />
              <p className="text-sm font-semibold text-[#292720]">No matching transactions</p>
              <p className="text-xs text-[#777064]">Try adjusting your search or filter criteria.</p>
            </div>
          ) : (
            <>
              {/* Desktop 6-Column Table (no horizontal scrolling) */}
              <div className="hidden md:block">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#FAF5EC]/80 border-b border-[#E5DED1] text-[#777064] font-semibold uppercase tracking-wider text-[10px]">
                    <tr>
                      <th className="py-3 pl-4 pr-2 w-28">Date</th>
                      <th className="py-3 px-3">Customer</th>
                      <th className="py-3 px-3">Purchased Item</th>
                      <th className="py-3 px-3 text-right w-24">Amount</th>
                      <th className="py-3 px-3 w-28">Status</th>
                      <th className="py-3 pl-2 pr-4 text-right w-28">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5DED1]">
                    {pagedPayments.map((p, idx) => {
                      const rowKey = p.id || `${p.orderId || 'tx'}-${idx}`
                      const isExpanded = expandedRowId === rowKey
                      const isSub = p.type === 'subscription' || Boolean(p.planTier)
                      const itemTitle = p.packName || p.planName || (isSub ? 'Plan Subscription' : 'Storage Pack')

                      return (
                        <React.Fragment key={rowKey}>
                          <tr className="hover:bg-[#FAF5EC]/50 transition-colors">
                            <td className="py-3.5 pl-4 pr-2 text-[#777064] whitespace-nowrap font-medium">
                              {formatShortDate(p.date)}
                            </td>

                            <td className="py-3.5 px-3 min-w-0">
                              <Link
                                href={`/admin/users/${p.userId}`}
                                className="font-semibold text-[#292720] hover:text-[#9C7D47] hover:underline block truncate"
                              >
                                {p.userName}
                              </Link>
                              <span className="text-[11px] text-[#777064] block truncate">{p.userEmail}</span>
                            </td>

                            <td className="py-3.5 px-3">
                              <div className="font-semibold text-[#292720]">{itemTitle}</div>
                              <div className="text-[11px] text-[#777064] flex items-center gap-1 mt-0.5">
                                {isSub ? (
                                  <Crown className="h-3 w-3 text-[#9C7D47]" />
                                ) : (
                                  <HardDrive className="h-3 w-3 text-[#9C7D47]" />
                                )}
                                <span>{isSub ? 'Subscription' : 'Vault Storage'}</span>
                              </div>
                            </td>

                            <td className="py-3.5 px-3 text-right font-bold text-[#292720] tabular-nums whitespace-nowrap">
                              {formatINR(Number(p.amountINR) || 0)}
                            </td>

                            <td className="py-3.5 px-3 whitespace-nowrap">
                              {renderStatusBadge(p.status)}
                            </td>

                            <td className="py-3.5 pl-2 pr-4 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => setExpandedRowId(isExpanded ? null : rowKey)}
                                  aria-expanded={isExpanded}
                                  aria-label={isExpanded ? 'Collapse details' : 'Expand details'}
                                  className="p-1.5 rounded-lg text-[#777064] hover:text-[#292720] hover:bg-[#F3EFE5] transition-colors cursor-pointer"
                                >
                                  {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDrawerPayment(p)}
                                  className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-[#292720] bg-[#FAF5EC] hover:bg-[#F3EFE5] border border-[#E5DED1] transition-colors cursor-pointer"
                                >
                                  View
                                </button>
                              </div>
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="bg-[#FAF5EC]/40">
                              <td colSpan={6} className="px-6 py-3.5 border-t border-[#E5DED1]/70">
                                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 text-[11px]">
                                  <div>
                                    <span className="text-[#777064] font-medium block mb-0.5">Payment ID</span>
                                    <div className="inline-flex items-center gap-1 font-mono text-[#292720]">
                                      <span className="truncate max-w-[160px]">{p.paymentId || 'N/A'}</span>
                                      {p.paymentId && (
                                        <button
                                          type="button"
                                          onClick={() => handleCopy(p.paymentId || '', `ep_${rowKey}`)}
                                          className="p-0.5 text-[#777064] hover:text-[#9C7D47] cursor-pointer"
                                          title="Copy Payment ID"
                                        >
                                          {copiedField === `ep_${rowKey}` ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                                        </button>
                                      )}
                                    </div>
                                  </div>

                                  <div>
                                    <span className="text-[#777064] font-medium block mb-0.5">Order ID</span>
                                    <div className="inline-flex items-center gap-1 font-mono text-[#292720]">
                                      <span className="truncate max-w-[160px]">{p.orderId || 'N/A'}</span>
                                      {p.orderId && (
                                        <button
                                          type="button"
                                          onClick={() => handleCopy(p.orderId || '', `eo_${rowKey}`)}
                                          className="p-0.5 text-[#777064] hover:text-[#9C7D47] cursor-pointer"
                                          title="Copy Order ID"
                                        >
                                          {copiedField === `eo_${rowKey}` ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                                        </button>
                                      )}
                                    </div>
                                  </div>

                                  <div>
                                    <span className="text-[#777064] font-medium block mb-0.5">Timestamp</span>
                                    <span className="text-[#292720]">{formatFullTimestamp(p.date)}</span>
                                  </div>

                                  <div>
                                    <span className="text-[#777064] font-medium block mb-0.5">Metadata</span>
                                    <span className="text-[#292720]">
                                      {p.storageFormatted ? `+${p.storageFormatted}` : p.planTier ? `${p.planTier.toUpperCase()} tier` : isSub ? 'Subscription' : 'Storage Pack'}
                                    </span>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Card List */}
              <div className="md:hidden divide-y divide-[#E5DED1]">
                {pagedPayments.map((p, idx) => {
                  const rowKey = p.id || `${p.orderId || 'm'}-${idx}`
                  const isSub = p.type === 'subscription' || Boolean(p.planTier)
                  const itemTitle = p.packName || p.planName || (isSub ? 'Plan Subscription' : 'Storage Pack')
                  return (
                    <div key={rowKey} className="p-4 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-[#292720] truncate">{itemTitle}</div>
                          <div className="text-xs text-[#777064] truncate">{p.userName} • {p.userEmail}</div>
                        </div>
                        <div className="text-sm font-bold text-[#292720] tabular-nums">{formatINR(Number(p.amountINR) || 0)}</div>
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <div className="flex items-center gap-2">
                          {renderStatusBadge(p.status)}
                          <span className="text-[11px] text-[#777064]">{formatShortDate(p.date)}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setDrawerPayment(p)}
                          className="px-3 py-1 rounded-lg text-xs font-semibold text-[#292720] bg-[#FAF5EC] border border-[#E5DED1] cursor-pointer"
                        >
                          View
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Pagination Footer */}
              <div className="px-4 py-3 border-t border-[#E5DED1] bg-[#FAF5EC]/40 flex items-center justify-between text-xs text-[#777064]">
                <span>
                  Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filteredPayments.length)} of {filteredPayments.length}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] hover:bg-[#FAF5EC] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                    aria-label="Previous page"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="px-2 font-medium text-[#292720] tabular-nums">
                    {safePage} / {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                    className="p-1.5 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] hover:bg-[#FAF5EC] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                    aria-label="Next page"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      ) : (
        /* Manual Access Grants Tab (preserves full expiry audit logic) */
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl shadow-2xs overflow-hidden">
          <div className="p-4 border-b border-[#E5DED1] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-[#292720] mr-1">
                Access Grants ({filteredGrants.length} of {totalGrants})
              </span>
              {(
                [
                  { key: 'all', label: 'All' },
                  { key: 'active', label: 'Active' },
                  { key: 'expired', label: 'Expired' },
                  { key: 'revoked', label: 'Revoked' },
                ] as const
              ).map((item) => {
                const isSelected = grantStatusFilter === item.key
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setGrantStatusFilter(item.key)}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-[#292720] text-[#FFFCF5]'
                        : 'bg-[#FAF5EC] text-[#777064] hover:text-[#292720] border border-[#E5DED1]'
                    }`}
                  >
                    {item.label} ({grantCounts[item.key]})
                  </button>
                )
              })}
            </div>
            <button
              onClick={fetchGrants}
              className="text-[11px] font-semibold text-[#9C7D47] hover:underline cursor-pointer self-start sm:self-auto"
            >
              Refresh List
            </button>
          </div>

          {isLoadingGrants ? (
            <div className="p-14 flex flex-col items-center justify-center gap-3">
              <Loader2 className="h-5 w-5 text-[#9C7D47] animate-spin" />
              <p className="text-xs text-[#777064]">Loading access grants...</p>
            </div>
          ) : filteredGrants.length === 0 ? (
            <div className="p-14 text-center space-y-2">
              <Crown className="h-8 w-8 text-[#A8A49B] mx-auto" />
              <p className="text-sm font-semibold text-[#292720]">
                {grantStatusFilter === 'all' ? 'No manual grants recorded' : `No ${grantStatusFilter} grants found`}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#FAF5EC]/80 border-b border-[#E5DED1] text-[#777064] font-semibold uppercase tracking-wider text-[10px]">
                  <tr>
                    <th className="py-3 px-4">Target User</th>
                    <th className="py-3 px-4">Tier</th>
                    <th className="py-3 px-4">Expiry (UTC)</th>
                    <th className="py-3 px-4">Granted By</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5DED1]">
                  {filteredGrants.map((g) => (
                    <tr key={g.id} className="hover:bg-[#FAF5EC]/40 transition-colors">
                      <td className="py-3.5 px-4">
                        <div className="font-semibold text-[#292720]">{g.user_email}</div>
                        <div className="text-[11px] text-[#777064]">{g.reason || 'Manual grant'}</div>
                      </td>

                      <td className="py-3.5 px-4">
                        {g.tier === 'elite' ? (
                          <span className="px-2.5 py-0.5 rounded-full bg-[#1B1D21] text-[#D4AF37] border border-[#D4AF37]/40 text-[10px] font-bold">
                            Elite
                          </span>
                        ) : (
                          <span className="px-2.5 py-0.5 rounded-full bg-[#9C7D47]/15 text-[#9C7D47] border border-[#9C7D47]/30 text-[10px] font-bold">
                            Pro
                          </span>
                        )}
                      </td>

                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className="font-medium text-[#292720]">{formatUtcExpiryDate(g.expires_at)}</div>
                        {g.effectiveStatus === 'active' && g.remainingDays !== null && (
                          <div className="text-[10px] text-emerald-700 font-semibold">
                            {g.remainingDays} {g.remainingDays === 1 ? 'day' : 'days'} remaining
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4 text-[#777064]">{g.granted_by_email}</td>

                      <td className="py-3.5 px-4">
                        {g.effectiveStatus === 'active' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-800 border border-emerald-500/20 text-[10px] font-bold">
                            <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                            Active
                          </span>
                        ) : g.effectiveStatus === 'expired' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800 border border-amber-500/30 text-[10px] font-bold">
                            <AlertTriangle className="h-3 w-3 text-amber-600" />
                            Expired
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/10 text-red-800 border border-red-500/25 text-[10px] font-bold">
                            <XCircle className="h-3 w-3 text-red-500" />
                            Revoked
                          </span>
                        )}
                      </td>

                      <td className="py-3.5 px-4 text-right">
                        {g.effectiveStatus === 'active' && (
                          <button
                            onClick={() => handleRevoke(g)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-red-500/30 bg-white hover:bg-red-50 text-[11px] font-semibold text-red-700 transition-colors cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>Revoke</span>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Slide-over Transaction Detail Drawer */}
      {drawerPayment && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-[#1B1D21]/40 backdrop-blur-xs"
          onClick={() => setDrawerPayment(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Transaction details"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-[#FFFCF5] border-l border-[#E5DED1] h-full shadow-2xl flex flex-col fm-fade-up"
          >
            <div className="p-5 border-b border-[#E5DED1] flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-[#292720]">Transaction Details</h2>
                <p className="text-xs text-[#777064]">{formatFullTimestamp(drawerPayment.date)}</p>
              </div>
              <button
                type="button"
                onClick={() => setDrawerPayment(null)}
                aria-label="Close transaction details"
                className="p-1.5 rounded-lg text-[#777064] hover:text-[#292720] hover:bg-[#FAF5EC] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
              <div className="p-4 rounded-2xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-between">
                <div>
                  <span className="text-[11px] text-[#777064] block">Amount</span>
                  <span className="text-2xl font-bold text-[#292720] tabular-nums">
                    {formatINR(Number(drawerPayment.amountINR) || 0)}
                  </span>
                </div>
                {renderStatusBadge(drawerPayment.status)}
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between py-2 border-b border-[#E5DED1]/70">
                  <span className="text-[#777064]">Customer</span>
                  <Link
                    href={`/admin/users/${drawerPayment.userId}`}
                    className="font-semibold text-[#9C7D47] hover:underline inline-flex items-center gap-1"
                  >
                    <span>{drawerPayment.userName}</span>
                    <ExternalLink className="h-3 w-3" />
                  </Link>
                </div>

                <div className="flex items-center justify-between py-2 border-b border-[#E5DED1]/70">
                  <span className="text-[#777064]">Email</span>
                  <span className="font-medium text-[#292720]">{drawerPayment.userEmail}</span>
                </div>

                <div className="flex items-center justify-between py-2 border-b border-[#E5DED1]/70">
                  <span className="text-[#777064]">Purchased Item</span>
                  <span className="font-semibold text-[#292720]">
                    {drawerPayment.packName || drawerPayment.planName || 'Plan Subscription'}
                  </span>
                </div>

                <div className="flex items-center justify-between py-2 border-b border-[#E5DED1]/70">
                  <span className="text-[#777064]">Payment Type</span>
                  <span className="font-medium text-[#292720]">
                    {drawerPayment.type === 'subscription' || drawerPayment.planTier ? 'Subscription' : 'Vault Storage'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 py-2 border-b border-[#E5DED1]/70">
                  <span className="text-[#777064] shrink-0">Payment ID</span>
                  <div className="inline-flex items-center gap-1 font-mono text-[#292720] min-w-0">
                    <span className="truncate">{drawerPayment.paymentId || 'N/A'}</span>
                    {drawerPayment.paymentId && (
                      <button
                        type="button"
                        onClick={() => handleCopy(drawerPayment.paymentId || '', 'drawer_pid')}
                        className="p-1 hover:text-[#9C7D47] cursor-pointer"
                      >
                        {copiedField === 'drawer_pid' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 py-2 border-b border-[#E5DED1]/70">
                  <span className="text-[#777064] shrink-0">Order ID</span>
                  <div className="inline-flex items-center gap-1 font-mono text-[#292720] min-w-0">
                    <span className="truncate">{drawerPayment.orderId || 'N/A'}</span>
                    {drawerPayment.orderId && (
                      <button
                        type="button"
                        onClick={() => handleCopy(drawerPayment.orderId || '', 'drawer_oid')}
                        className="p-1 hover:text-[#9C7D47] cursor-pointer"
                      >
                        {copiedField === 'drawer_oid' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                      </button>
                    )}
                  </div>
                </div>

                {drawerPayment.storageFormatted && (
                  <div className="flex items-center justify-between py-2 border-b border-[#E5DED1]/70">
                    <span className="text-[#777064]">Storage Added</span>
                    <span className="font-semibold text-[#292720]">{drawerPayment.storageFormatted}</span>
                  </div>
                )}
              </div>
            </div>

            <div className="p-4 border-t border-[#E5DED1] bg-[#FAF5EC]/50 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDrawerPayment(null)}
                className="px-3.5 py-2 rounded-xl border border-[#E5DED1] bg-[#FFFCF5] text-xs font-semibold text-[#777064] hover:text-[#292720] cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedInvoice(drawerPayment)
                  setDrawerPayment(null)
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#9C7D47] hover:bg-[#856837] text-xs font-semibold text-[#FFFCF5] shadow-xs cursor-pointer"
              >
                <Receipt className="h-3.5 w-3.5" />
                <span>Open Invoice</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Grant Access Modal */}
      {showGrantModal && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E5DED1]">
              <div className="flex items-center gap-2">
                <Crown className="h-5 w-5 text-[#9C7D47]" />
                <h2 className="text-sm font-bold text-[#292720]">Grant Pro / Elite Plan Access</h2>
              </div>
              <button
                onClick={() => setShowGrantModal(false)}
                className="text-xs text-[#777064] hover:text-[#292720] font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleGrantSubmit} className="space-y-4 text-xs">
              <div className="space-y-1">
                <label className="font-semibold text-[#777064]">User Email Address</label>
                <input
                  type="email"
                  required
                  value={targetEmail}
                  onChange={(e) => setTargetEmail(e.target.value)}
                  placeholder="e.g. user@example.com"
                  className="w-full text-xs px-3.5 py-2.5 rounded-xl border border-[#D8D0C2] bg-white text-[#292720] focus:ring-2 focus:ring-[#9C7D47] focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-semibold text-[#777064]">Subscription Tier</label>
                  <select
                    value={tier}
                    onChange={(e) => setTier(e.target.value as 'pro' | 'elite')}
                    className="w-full text-xs px-3.5 py-2.5 rounded-xl border border-[#D8D0C2] bg-white text-[#292720] focus:ring-2 focus:ring-[#9C7D47] focus:outline-none"
                  >
                    <option value="pro">Pro Intelligence (₹249)</option>
                    <option value="elite">Elite Intelligence (₹499)</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="font-semibold text-[#777064]">Access Duration</label>
                  <select
                    value={durationDays}
                    onChange={(e) => setDurationDays(e.target.value)}
                    className="w-full text-xs px-3.5 py-2.5 rounded-xl border border-[#D8D0C2] bg-white text-[#292720] focus:ring-2 focus:ring-[#9C7D47] focus:outline-none"
                  >
                    <option value="7">7 Days (Trial)</option>
                    <option value="30">30 Days (1 Month)</option>
                    <option value="90">90 Days (Quarter)</option>
                    <option value="365">365 Days (1 Year)</option>
                    <option value="lifetime">Lifetime (No Expiry)</option>
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <label className="font-semibold text-[#777064]">Reason / Note</label>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. VIP partner, academic grant, beta tester"
                  className="w-full text-xs px-3.5 py-2.5 rounded-xl border border-[#D8D0C2] bg-white text-[#292720] focus:ring-2 focus:ring-[#9C7D47] focus:outline-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowGrantModal(false)}
                  className="px-4 py-2 rounded-xl border border-[#D8D0C2] bg-white hover:bg-[#FAF5EC] text-xs font-semibold text-[#777064] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-xl bg-[#9C7D47] hover:bg-[#856837] text-xs font-bold text-white shadow-xs disabled:opacity-50 cursor-pointer"
                >
                  {isSubmitting ? 'Granting...' : 'Confirm Grant'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {selectedInvoice && (
        <PaymentDetailsModal
          payment={selectedInvoice}
          onClose={() => setSelectedInvoice(null)}
          userEmail={selectedInvoice.userEmail}
          userName={selectedInvoice.userName}
        />
      )}
    </div>
  )
}
