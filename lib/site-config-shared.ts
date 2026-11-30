export interface HeroContent {
  badge: string
  headline: string
  highlightText: string
  subheadline: string
  primaryCtaText: string
  secondaryCtaText: string
}

export interface AnnouncementContent {
  enabled: boolean
  text: string
  linkText: string
  linkUrl: string
  variant: 'gold' | 'emerald' | 'amber'
}

export interface PricingCopyContent {
  freeSubheading: string
  proSubheading: string
  eliteSubheading: string
  proBadge: string
  eliteBadge: string
}

export interface SettingsContent {
  maintenanceMode: boolean
  allowNewSignups: boolean
  supportEmail: string
  contactNotice: string
  maintenanceMessage?: string
}

export interface CMSData {
  hero: HeroContent
  announcement: AnnouncementContent
  pricing: PricingCopyContent
  settings: SettingsContent
}

export interface PublicSiteConfig {
  maintenanceMode: boolean
  maintenanceMessage: string
  supportEmail: string
  allowNewSignups: boolean
  publishedAt: string | null
}

export const DEFAULT_MAINTENANCE_MESSAGE =
  'Scheduled system maintenance is currently underway. All FileMind services, uploads, search, and AI features remain available.'

export const DEFAULT_CMS_DATA: CMSData = {
  hero: {
    badge: 'Dual-Engine Document Intelligence Platform',
    headline: 'Your Documents.',
    highlightText: 'Understood with AI.',
    subheadline:
      'Organize hundreds of complex PDFs, search meaning with semantic vectors, extract structured metadata, and verify facts with grounded page-level citations.',
    primaryCtaText: 'Start Free Forever',
    secondaryCtaText: 'View Pricing & Plans',
  },
  announcement: {
    enabled: false,
    text: '🚀 Welcome to FileMind 2.0: Dual-Engine Vector Search & Biometric Encryption are now live!',
    linkText: 'Learn More',
    linkUrl: '/about',
    variant: 'gold',
  },
  pricing: {
    freeSubheading: 'Essential PDF management & private cloud storage for individuals.',
    proSubheading: 'For legal, finance, and technical researchers needing AI extraction.',
    eliteSubheading: 'High-volume workflows, 10 GB storage, and hardware biometric vault.',
    proBadge: 'RECOMMENDED',
    eliteBadge: 'ADVANCED POWER',
  },
  settings: {
    maintenanceMode: false,
    allowNewSignups: true,
    supportEmail: 'contact@filemindhub.xyz',
    contactNotice: 'Our technical support team typically responds within 2-4 business hours.',
  },
}

export const DEFAULT_PUBLIC_SITE_CONFIG: PublicSiteConfig = {
  maintenanceMode: false,
  maintenanceMessage: DEFAULT_MAINTENANCE_MESSAGE,
  supportEmail: DEFAULT_CMS_DATA.settings.supportEmail,
  allowNewSignups: DEFAULT_CMS_DATA.settings.allowNewSignups,
  publishedAt: null,
}

function asObject(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {}
}

export function normalizeCMSData(raw?: unknown): CMSData {
  const obj = asObject(raw)
  const rawHero = asObject(obj.hero)
  const rawAnnouncement = asObject(obj.announcement)
  const rawPricing = asObject(obj.pricing)
  const rawSettings = asObject(obj.settings)

  const settings: SettingsContent = {
    maintenanceMode:
      typeof rawSettings.maintenanceMode === 'boolean'
        ? rawSettings.maintenanceMode
        : DEFAULT_CMS_DATA.settings.maintenanceMode,
    allowNewSignups:
      typeof rawSettings.allowNewSignups === 'boolean'
        ? rawSettings.allowNewSignups
        : DEFAULT_CMS_DATA.settings.allowNewSignups,
    supportEmail:
      typeof rawSettings.supportEmail === 'string' && rawSettings.supportEmail.trim()
        ? rawSettings.supportEmail.trim()
        : DEFAULT_CMS_DATA.settings.supportEmail,
    contactNotice:
      typeof rawSettings.contactNotice === 'string' && rawSettings.contactNotice.trim()
        ? rawSettings.contactNotice.trim()
        : DEFAULT_CMS_DATA.settings.contactNotice,
  }

  if (typeof rawSettings.maintenanceMessage === 'string' && rawSettings.maintenanceMessage.trim()) {
    settings.maintenanceMessage = rawSettings.maintenanceMessage.trim()
  }

  const rawVariant = rawAnnouncement.variant
  const variant: AnnouncementContent['variant'] =
    rawVariant === 'emerald' || rawVariant === 'amber' || rawVariant === 'gold'
      ? rawVariant
      : DEFAULT_CMS_DATA.announcement.variant

  return {
    hero: {
      ...DEFAULT_CMS_DATA.hero,
      ...(rawHero as Partial<HeroContent>),
    },
    announcement: {
      ...DEFAULT_CMS_DATA.announcement,
      ...(rawAnnouncement as Partial<AnnouncementContent>),
      enabled:
        typeof rawAnnouncement.enabled === 'boolean'
          ? rawAnnouncement.enabled
          : DEFAULT_CMS_DATA.announcement.enabled,
      variant,
    },
    pricing: {
      ...DEFAULT_CMS_DATA.pricing,
      ...(rawPricing as Partial<PricingCopyContent>),
    },
    settings,
  }
}

export function sanitizePublicSiteConfig(
  cms: CMSData,
  publishedAt: string | null = null
): PublicSiteConfig {
  const normalized = normalizeCMSData(cms)
  const configuredMessage = normalized.settings.maintenanceMessage?.trim()
  return {
    maintenanceMode: Boolean(normalized.settings.maintenanceMode),
    maintenanceMessage: configuredMessage || DEFAULT_MAINTENANCE_MESSAGE,
    supportEmail: normalized.settings.supportEmail || DEFAULT_CMS_DATA.settings.supportEmail,
    allowNewSignups: Boolean(normalized.settings.allowNewSignups),
    publishedAt,
  }
}

export function isAdminRoutePath(pathname?: string | null): boolean {
  if (!pathname) return false
  return pathname === '/admin' || pathname.startsWith('/admin/')
}

export function shouldDisplayMaintenanceBanner(params: {
  maintenanceMode: boolean
  isAdmin: boolean
  pathname?: string | null
}): boolean {
  if (!params.maintenanceMode) return false
  if (params.isAdmin) return false
  if (isAdminRoutePath(params.pathname)) return false
  return true
}
