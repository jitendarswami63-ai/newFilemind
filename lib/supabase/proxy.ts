import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

export async function updateSession(request: NextRequest) {
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-url', request.nextUrl.pathname + request.nextUrl.search)

  let supabaseResponse = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  })

  if (request.nextUrl.pathname === '/auth/callback') {
    return supabaseResponse
  }

  const hasAuthCookies = request.cookies.getAll().some((c) => c.name.startsWith('sb-'))
  if (!hasAuthCookies) {
    return supabaseResponse
  }

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({
            request: {
              headers: requestHeaders,
            },
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  try {
    await supabase.auth.getClaims()
  } catch (err) {
    console.warn(
      '[Supabase Proxy] Failed to parse or verify auth claims:',
      err instanceof Error ? err.message : 'Unknown error'
    )
  }

  return supabaseResponse
}
