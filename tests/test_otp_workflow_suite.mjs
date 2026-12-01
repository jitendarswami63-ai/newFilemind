import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  EMAIL_OTP_MAX_LENGTH,
  TOTP_CODE_LENGTH,
  buildAuthCallbackUrl,
  isUserEmailVerified,
  isValidEmailOtp,
  isValidTotpCode,
  normalizeEmailAddress,
  resendSignupVerificationEmail,
  sanitizeInternalPath,
  sanitizeNumericOtp,
  extractCooldownSeconds,
  formatOtpErrorMessage,
  verifyEmailVerificationOtp,
} from '../lib/auth/otp.ts'

function readRepo(relPath) {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8')
}

async function run() {
  console.log('====================================================')
  console.log('🧪 FILEMIND EMAIL VERIFICATION & OTP SUITE')
  console.log('====================================================')

  // 1. OTP format support (6-10 digit Supabase email OTPs + 6-digit TOTP) & copy-paste cleaning
  assert.equal(sanitizeNumericOtp('123456', EMAIL_OTP_MAX_LENGTH), '123456')
  assert.equal(sanitizeNumericOtp('12345678', EMAIL_OTP_MAX_LENGTH), '12345678')
  assert.equal(sanitizeNumericOtp('1234 5678\n', EMAIL_OTP_MAX_LENGTH), '12345678')
  assert.equal(sanitizeNumericOtp('123 456', TOTP_CODE_LENGTH), '123456')
  assert.equal(isValidEmailOtp('123456'), true)
  assert.equal(isValidEmailOtp('12345678'), true)
  assert.equal(isValidEmailOtp('12345'), false)
  assert.equal(isValidTotpCode('123 456'), true)
  assert.equal(normalizeEmailAddress(' Aditya.Sh8152@GMAIL.com '), 'aditya.sh8152@gmail.com')
  assert.equal(extractCooldownSeconds('For security purposes, you can only request this after 47 seconds.'), 47)
  assert.ok(formatOtpErrorMessage('Invalid TOTP code', 'totp').includes('6-digit'))
  console.log('PASS [1]: Supports 6-10 digit email OTPs, 6-digit TOTP, and whitespace-safe paste sanitization')

  // 2. Callback URL & Open-Redirect sanitization
  assert.equal(
    buildAuthCallbackUrl('https://www.filemindhub.xyz', '/dashboard'),
    'https://www.filemindhub.xyz/auth/callback?next=%2Fdashboard'
  )
  assert.equal(sanitizeInternalPath('https://evil.com', '/dashboard'), '/dashboard')
  assert.equal(sanitizeInternalPath('//evil.com', '/dashboard'), '/dashboard')
  assert.equal(sanitizeInternalPath('/documents/123', '/dashboard'), '/documents/123')
  console.log('PASS [2]: Auth callback URLs preserve workspace target and reject open redirects')

  // 3. Verified email status checks
  assert.equal(isUserEmailVerified(null), false)
  assert.equal(isUserEmailVerified({ email_confirmed_at: null, confirmed_at: null }), false)
  assert.equal(isUserEmailVerified({ email_confirmed_at: '2026-12-01T20:44:09Z' }), true)
  assert.equal(isUserEmailVerified({ app_metadata: { provider: 'google' } }), true)
  console.log('PASS [3]: Unverified users denied workspace access while email/Google-verified users succeed')

  // 4. Email OTP verification & rate-limit handling
  let verifyCalls = []
  const mockSupabaseOk = {
    auth: {
      verifyOtp: async (payload) => {
        verifyCalls.push(payload)
        return {
          data: {
            session: { access_token: 'sess-123' },
            user: { id: 'u-1', email: payload.email, email_confirmed_at: '2026-12-02T00:00:00Z' },
          },
          error: null,
        }
      },
    },
  }

  const badShort = await verifyEmailVerificationOtp(mockSupabaseOk, { email: 'test@example.com', token: '12345' })
  assert.equal(badShort.verified, false)
  assert.equal(verifyCalls.length, 0)

  const ok8 = await verifyEmailVerificationOtp(mockSupabaseOk, { email: '  User@Example.COM ', token: '1234 5678' })
  assert.equal(ok8.verified, true)
  assert.equal(ok8.session?.access_token, 'sess-123')
  assert.deepEqual(verifyCalls[0], { email: 'user@example.com', token: '12345678', type: 'signup' })

  verifyCalls = []
  const mockRateLimited = {
    auth: {
      verifyOtp: async (payload) => {
        verifyCalls.push(payload)
        return { data: { session: null, user: null }, error: { message: 'Rate limit exceeded after 40 seconds', status: 429 } }
      },
    },
  }
  const rl = await verifyEmailVerificationOtp(mockRateLimited, { email: 'u@example.com', token: '123456' })
  assert.equal(rl.verified, false)
  assert.equal(verifyCalls.length, 1)
  assert.ok(rl.error?.includes('40 seconds'))
  console.log('PASS [4]: OTP verifier validates, normalizes, and respects rate limits')

  // 5. Resend verification helper checks
  let resendCalls = []
  const mockResendOk = {
    auth: {
      resend: async (payload) => {
        resendCalls.push(payload)
        return { data: { user: null, session: null }, error: null }
      },
    },
  }
  const sent = await resendSignupVerificationEmail(mockResendOk, {
    email: ' User@Example.com ',
    emailRedirectTo: 'https://www.filemindhub.xyz/auth/callback?next=%2Fdashboard',
  })
  assert.equal(sent.sent, true)
  assert.equal(sent.cooldownSeconds, 60)
  assert.equal(resendCalls[0].type, 'signup')
  assert.equal(resendCalls[0].email, 'user@example.com')

  const mockResendLimit = {
    auth: {
      resend: async () => ({
        data: null,
        error: { message: 'For security purposes, you can only request this after 55 seconds.' },
      }),
    },
  }
  const limited = await resendSignupVerificationEmail(mockResendLimit, {
    email: 'user@example.com',
    emailRedirectTo: 'https://www.filemindhub.xyz/auth/callback?next=%2Fdashboard',
  })
  assert.equal(limited.sent, false)
  assert.equal(limited.cooldownSeconds, 55)
  console.log('PASS [5]: Resend verification triggers Supabase resend API cleanly and enforces cooldown')

  // 6. Structural invariants across auth pages, callback, proxy & dashboard protection
  const uiFiles = [
    'components/auth/VerifyEmailForm.tsx',
    'components/auth/LoginForm.tsx',
    'components/auth/VaultMfaEnrollmentModal.tsx',
    'components/auth/VaultMfaUnlockChallenge.tsx',
    'components/auth/VaultMfaDisableModal.tsx',
    'components/auth/BiometricUnlockChallenge.tsx',
  ]
  for (const file of uiFiles) {
    const src = readRepo(file)
    assert.ok(!src.includes('maxLength={6}'), `${file} must not truncate codes with DOM maxLength={6}`)
    assert.ok(src.includes('sanitizeNumericOtp'), `${file} must use sanitizeNumericOtp`)
  }

  for (const mfaFile of [
    'components/auth/LoginForm.tsx',
    'components/auth/VaultMfaEnrollmentModal.tsx',
    'components/auth/VaultMfaUnlockChallenge.tsx',
    'components/auth/VaultMfaDisableModal.tsx',
  ]) {
    const src = readRepo(mfaFile)
    assert.ok(src.includes('mfa.challengeAndVerify'), `${mfaFile} must use challengeAndVerify`)
    assert.ok(!src.includes('mfa.challenge('), `${mfaFile} must avoid duplicate mfa.challenge() calls`)
  }

  const signupSrc = readRepo('components/auth/SignupForm.tsx')
  assert.ok(signupSrc.includes('/verify-email'), 'SignupForm must redirect unverified signups to dedicated /verify-email page')
  assert.ok(signupSrc.includes('buildAuthCallbackUrl'), 'SignupForm must build callback URL pointing to /auth/callback')

  const verifyPageSrc = readRepo('app/(auth)/verify-email/page.tsx')
  assert.ok(verifyPageSrc.includes('VerifyEmailForm'), '/verify-email route must render VerifyEmailForm')

  const verifyFormSrc = readRepo('components/auth/VerifyEmailForm.tsx')
  assert.ok(verifyFormSrc.includes('Verify Your Email'), 'VerifyEmailForm must show Verify Your Email heading')
  assert.ok(verifyFormSrc.includes('Change Email'), 'VerifyEmailForm must include Change Email action')
  assert.ok(verifyFormSrc.includes('Resend Email'), 'VerifyEmailForm must include Resend Email action')

  const loginSrc = readRepo('components/auth/LoginForm.tsx')
  assert.ok(loginSrc.includes("step === 'verify_email'"), 'LoginForm supports inline OTP fallback when unconfirmed')
  assert.ok(loginSrc.includes('cross_browser_link'), 'LoginForm handles cross-browser PKCE link error guidance')

  const callbackSrc = readRepo('app/auth/callback/route.ts')
  assert.ok(callbackSrc.includes('exchangeCodeForSession'), 'Callback handles PKCE code exchange')
  assert.ok(callbackSrc.includes('token_hash') && callbackSrc.includes('verifyOtp'), 'Callback handles token_hash verification')
  assert.ok(callbackSrc.includes('redirectWithCookies'), 'Callback attaches session cookies directly onto redirect response')
  assert.ok(callbackSrc.includes('cross_browser_link'), 'Callback classifies missing PKCE verifier distinctly from expired tokens')

  const proxySrc = readRepo('lib/supabase/proxy.ts')
  assert.ok(proxySrc.includes("'/auth/callback'"), 'Middleware proxy skips getClaims interference on /auth/callback')

  const dashLayoutSrc = readRepo('app/(dashboard)/layout.tsx')
  assert.ok(dashLayoutSrc.includes('isUserEmailVerified'), 'Dashboard layout verifies user email confirmation before granting access')

  const recoveryApi = readRepo('app/api/documents/[id]/recovery-unlock/route.ts')
  assert.ok(recoveryApi.includes('sanitizeNumericOtp'), 'Recovery unlock endpoint sanitizes TOTP code')

  console.log('PASS [6]: All dedicated /verify-email, callback cookie, proxy, and route-protection invariants verified')
  console.log('\n🎉 All Email Verification & OTP workflow checks passed!')
}

run().catch((err) => {
  console.error('❌ Email Verification & OTP test suite failed:', err)
  process.exit(1)
})
