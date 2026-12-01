import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  EMAIL_OTP_MAX_LENGTH,
  TOTP_CODE_LENGTH,
  normalizeEmailAddress,
  sanitizeNumericOtp,
  isValidEmailOtp,
  isValidTotpCode,
  extractCooldownSeconds,
  formatOtpErrorMessage,
  verifyEmailVerificationOtp,
} from '../lib/auth/otp.ts'

function readRepo(relPath) {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8')
}

async function run() {
  console.log('====================================================')
  console.log('🧪 FILEMIND OTP & 2FA WORKFLOW VERIFICATION SUITE')
  console.log('====================================================')

  // 1. Pasting formatted codes & supporting 6..8 digit email OTPs
  assert.equal(sanitizeNumericOtp('12345678', EMAIL_OTP_MAX_LENGTH), '12345678', 'Must keep all 8 digits of Supabase email OTP')
  assert.equal(sanitizeNumericOtp(' 1234-5678 \n', EMAIL_OTP_MAX_LENGTH), '12345678', 'Must clean pasted 8-digit OTP with delimiters')
  assert.equal(sanitizeNumericOtp('123 456', TOTP_CODE_LENGTH), '123456', 'Must clean pasted 6-digit TOTP with spaces without truncating')
  assert.equal(sanitizeNumericOtp('G-987-654', TOTP_CODE_LENGTH), '987654')
  assert.equal(isValidEmailOtp('123456'), true)
  assert.equal(isValidEmailOtp('12345678'), true)
  assert.equal(isValidEmailOtp('12345'), false)
  assert.equal(isValidTotpCode('123 456'), true)
  assert.equal(isValidTotpCode('12345'), false)
  assert.equal(normalizeEmailAddress(' User.Name@Example.COM '), 'user.name@example.com')
  assert.equal(extractCooldownSeconds('For security purposes, you can only request this after 47 seconds.'), 47)
  assert.ok(formatOtpErrorMessage('Invalid TOTP code', 'totp').includes('6-digit'))
  console.log('PASS [1]: Numeric OTP sanitization handles 6-8 digit email OTPs and space/hyphen copy-paste cleanly')

  // 2. verifyEmailVerificationOtp handles 8-digit & 6-digit codes, trims email, and skips invalid local input
  let calls = []
  const mockSupabasePrimaryOk = {
    auth: {
      verifyOtp: async (payload) => {
        calls.push(payload)
        return {
          data: {
            session: { access_token: 'tok-1' },
            user: { id: 'u-1', email: payload.email },
          },
          error: null,
        }
      },
    },
  }

  const badShort = await verifyEmailVerificationOtp(mockSupabasePrimaryOk, { email: 'test@example.com', token: '12345' })
  assert.equal(badShort.verified, false)
  assert.equal(calls.length, 0, 'Short OTP must be rejected client-side without wasted API request')

  const ok8Digit = await verifyEmailVerificationOtp(mockSupabasePrimaryOk, { email: '  Test@Example.COM ', token: '1234 5678' })
  assert.equal(ok8Digit.verified, true)
  assert.equal(ok8Digit.session?.access_token, 'tok-1')
  assert.deepEqual(calls[0], { email: 'test@example.com', token: '12345678', type: 'signup' })
  console.log('PASS [2]: Email OTP verifier normalizes email, accepts 8-digit spaced paste, and skips invalid codes')

  // 3. Fallback to type: 'email' when signup template delivers email OTP type, without double-calling on 429
  calls = []
  const mockSupabaseTypeFallback = {
    auth: {
      verifyOtp: async (payload) => {
        calls.push(payload)
        if (payload.type === 'signup') {
          return { data: { session: null, user: null }, error: { message: 'Token has expired or is invalid', code: 'otp_expired', status: 403 } }
        }
        return { data: { session: { access_token: 'tok-2' }, user: { id: 'u-2' } }, error: null }
      },
    },
  }
  const fallbackOk = await verifyEmailVerificationOtp(mockSupabaseTypeFallback, { email: 'u@example.com', token: '654321' })
  assert.equal(fallbackOk.verified, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].type, 'email')

  calls = []
  const mockRateLimited = {
    auth: {
      verifyOtp: async (payload) => {
        calls.push(payload)
        return { data: { session: null, user: null }, error: { message: 'Rate limit exceeded after 40 seconds', status: 429 } }
      },
    },
  }
  const rateRes = await verifyEmailVerificationOtp(mockRateLimited, { email: 'u@example.com', token: '123456' })
  assert.equal(rateRes.verified, false)
  assert.equal(calls.length, 1, 'Must never double-call on HTTP 429 rate-limit errors')
  assert.ok(rateRes.error?.includes('40 seconds'))
  console.log('PASS [3]: Email OTP verifier falls back cleanly on type mismatch while respecting rate-limit errors')

  // 4. Component & Route structural checks
  const otpUiFiles = [
    'components/auth/SignupForm.tsx',
    'components/auth/LoginForm.tsx',
    'components/auth/VaultMfaEnrollmentModal.tsx',
    'components/auth/VaultMfaUnlockChallenge.tsx',
    'components/auth/VaultMfaDisableModal.tsx',
    'components/auth/BiometricUnlockChallenge.tsx',
  ]
  for (const file of otpUiFiles) {
    const src = readRepo(file)
    assert.ok(!src.includes('maxLength={6}'), `${file} must not set DOM maxLength={6} which truncates 8-digit OTPs and pasted whitespace`)
    assert.ok(src.includes('sanitizeNumericOtp'), `${file} must sanitize numeric OTP input cleanly`)
  }

  for (const mfaFile of [
    'components/auth/LoginForm.tsx',
    'components/auth/VaultMfaEnrollmentModal.tsx',
    'components/auth/VaultMfaUnlockChallenge.tsx',
    'components/auth/VaultMfaDisableModal.tsx',
  ]) {
    const src = readRepo(mfaFile)
    assert.ok(src.includes('mfa.challengeAndVerify'), `${mfaFile} must use single mfa.challengeAndVerify call`)
    assert.ok(!src.includes('mfa.challenge('), `${mfaFile} must not double-challenge TOTP after challengeAndVerify failure`)
  }

  const loginSrc = readRepo('components/auth/LoginForm.tsx')
  assert.ok(loginSrc.includes("step === 'verify_email'"), 'LoginForm must allow completing email OTP verification for unconfirmed accounts')

  const callbackSrc = readRepo('app/auth/callback/route.ts')
  assert.ok(callbackSrc.includes('exchangeCodeForSession'), 'Callback route preserves PKCE code exchange')
  assert.ok(callbackSrc.includes('token_hash') && callbackSrc.includes('verifyOtp'), 'Callback route supports token_hash email verification links across browsers')

  const recoveryApi = readRepo('app/api/documents/[id]/recovery-unlock/route.ts')
  assert.ok(recoveryApi.includes('sanitizeNumericOtp'), 'Recovery unlock endpoint sanitizes TOTP code')

  console.log('PASS [4]: All UI inputs, TOTP challenge flows, Login OTP recovery, and Auth callback handlers verified')
  console.log('\n🎉 All OTP & 2FA workflow checks passed!')
}

run().catch((err) => {
  console.error('❌ OTP Workflow test suite failed:', err)
  process.exit(1)
})
