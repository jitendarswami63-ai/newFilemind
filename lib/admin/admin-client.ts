let cachedEmail: string | null = null
let cachedIsAdmin = false
let inFlightAdminPromise: Promise<boolean> | null = null

export async function checkIsAdminClient(email?: string | null): Promise<boolean> {
  if (!email || typeof email !== 'string') return false
  const normalizedEmail = email.trim().toLowerCase()

  if (cachedEmail === normalizedEmail) {
    return cachedIsAdmin
  }

  if (typeof window !== 'undefined') {
    try {
      const stored = sessionStorage.getItem(`filemind_admin_${normalizedEmail}`)
      if (stored === 'true') {
        cachedEmail = normalizedEmail
        cachedIsAdmin = true
        return true
      }
      if (stored === 'false') {
        sessionStorage.removeItem(`filemind_admin_${normalizedEmail}`)
      }
    } catch {}
  }

  if (inFlightAdminPromise) {
    return inFlightAdminPromise
  }

  inFlightAdminPromise = (async () => {
    try {
      const res = await fetch('/api/admin/check', { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        const isAdmin = Boolean(data?.isAdmin)
        cachedEmail = normalizedEmail
        cachedIsAdmin = isAdmin
        if (typeof window !== 'undefined') {
          try {
            if (isAdmin) {
              sessionStorage.setItem(`filemind_admin_${normalizedEmail}`, 'true')
            } else {
              sessionStorage.removeItem(`filemind_admin_${normalizedEmail}`)
            }
          } catch {}
        }
        return isAdmin
      }
      return false
    } catch {
      return false
    } finally {
      inFlightAdminPromise = null
    }
  })()

  return inFlightAdminPromise
}
