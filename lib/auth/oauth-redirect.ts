function isLocalhostHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1'
}

export function getTrustedCallbackOrigin(): string {
  const isDev = process.env.NODE_ENV === 'development'
  const raw = process.env.NEXT_PUBLIC_APP_URL?.trim()

  if (!raw) {
    if (isDev) {
      return 'http://localhost:3000'
    }
    throw new Error(
      'NEXT_PUBLIC_APP_URL is not configured. OAuth callbacks require an explicit trusted origin outside local development.'
    )
  }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('NEXT_PUBLIC_APP_URL is malformed. OAuth callback failed closed.')
  }

  const isLocal = isLocalhostHost(parsed.hostname)
  if (isLocal && !isDev) {
    throw new Error('Localhost NEXT_PUBLIC_APP_URL is not permitted outside local development.')
  }

  if (parsed.protocol !== 'https:' && !(isDev && isLocal && parsed.protocol === 'http:')) {
    throw new Error('NEXT_PUBLIC_APP_URL must use https:// outside local development.')
  }

  return parsed.origin
}

export function sanitizeCallbackNextPath(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') {
    return '/'
  }

  const trimmed = raw.trim()
  if (!trimmed.startsWith('/')) {
    return '/'
  }

  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return '/'
  }

  if (trimmed.includes('\\') || /[\x00-\x1F\x7F]/.test(trimmed)) {
    return '/'
  }

  try {
    const sentinelOrigin = 'https://filemind.invalid'
    const parsed = new URL(trimmed, sentinelOrigin)
    if (parsed.origin !== sentinelOrigin) {
      return '/'
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return '/'
  }
}

export function buildSafeOAuthRedirectUrl(path?: string | null): string {
  const origin = getTrustedCallbackOrigin()
  const safePath = sanitizeCallbackNextPath(path)
  return `${origin}${safePath}`
}
