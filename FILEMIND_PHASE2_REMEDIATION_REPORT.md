# FileMind SaaS — Phase 2 Security Remediation Report

**Report Date:** November 25, 2026  
**Branch:** `security/phase2-remediation` (Branched cleanly from `main` at `f99aefa`)  
**Status:** All Stages 1–6 Completed & Verified Locally (Not Deployed to Production)  

---

## 1. Vulnerabilities Fixed

| ID | Vulnerability | Severity | Commit | Resolution Summary |
| :--- | :--- | :--- | :--- | :--- |
| **F-01** | Client-Writable Plan/Tier Privilege Escalation via `user_metadata` | **HIGH** | `af375cb` | Removed all entitlement trust from `user_metadata`. Moved tiers, manual grants, billing history, storage packs, AI usage counters, account suspension status, and BYOK keys into server-controlled `app_metadata` + PostgreSQL tables (`admin_subscription_grants`, `user_subscriptions`, `verified_payments`). Fixed `dynamic-plans.ts` admin lookup so it never falls back to `users[0]`. Added `strictByok` guard so free users with BYOK cannot fall back to server `NVIDIA_API_KEY`. |
| **F-02** | Known Critical & High CVEs in `next@16.3.5`, `zod`, `sharp`, `source-map-js`, `brace-expansion` | **HIGH** | `0e8848c` | Upgraded `next` & `eslint-config-next` to `16.4.6`, `zod` to `4.6.7`, `sharp` to `0.35.5`, and regenerated `package-lock.json` via `npm audit fix`. `npm audit` now reports **0 vulnerabilities**. |
| **F-03** | CMS Draft Content Disclosure in `website_content` RLS Policy | **MEDIUM** | `34fffa9` | Revoked table-wide `SELECT` from `PUBLIC`, `anon`, and `authenticated` on `public.website_content`, granted column-level `SELECT (id, published_content, published_at)`, and created `public.published_website_content` (`WITH (security_invoker = true)`). Added `import 'server-only'` and `getPublishedCMSSection()` in `lib/admin/cms.ts`. |
| **F-04** | Missing `search_path` on Trigger Function `public.set_updated_at()` | **MEDIUM** | `58f65ad` | Added `SET search_path = ''` and `pg_catalog.now()` to `public.set_updated_at()` in `09_document_sharing.sql` and created `17_hardening_search_path.sql`. |
| **F-06** | PostgREST Delimiter Injection Risk in Admin Audit Search | **LOW** | `58f65ad` | Sanitized `filter.search` in `lib/admin/audit.ts` with `.replace(/[,()\\"]/g, ' ').trim()`. |
| **F-07** | Non-Constant Time Secret Comparison in Cron Worker | **LOW** | `58f65ad` | Replaced `!==` in `app/api/cron/process-queue/route.ts` with `crypto.timingSafeEqual()` guarded by byte-length equality. |
| **Extra** | Raw Exception Messages Returned in User-Facing 500s | **LOW** | `58f65ad` | Logged internal exceptions server-side and returned generic safe messages in `plans`, `profile`, `subscription`, and `verify-payment` routes. |

*(Note: F-05 — Distributed Serverless Rate Limiting requires external infrastructure such as Cloudflare WAF / Upstash Redis; see Section 8 Remaining Risks.)*

---

## 2. Exact Files Changed

### Stage 1 (`af375cb`)
- `lib/subscription/plans.ts`
- `lib/subscription/plan-server.ts`
- `lib/subscription/plan.tsx`
- `lib/subscription/dynamic-plans.ts`
- `lib/admin/subscriptions.ts`
- `lib/admin/data.ts`
- `lib/ai/providers/types.ts`
- `lib/ai/providers/index.ts`
- `lib/ai/ask-ai.ts`
- `lib/ai/processor.ts`
- `lib/ai/index-document.ts`
- `lib/files/processing-engine.ts`
- `types/document.ts`
- `app/api/subscription/route.ts`
- `app/api/verify-payment/route.ts`
- `app/api/payments/details/route.ts`
- `app/api/ask/route.ts`
- `app/api/search/route.ts`
- `app/api/documents/confirm-upload/route.ts`
- `app/api/documents/process-queue/route.ts`
- `app/api/documents/[id]/reindex/route.ts`
- `app/api/documents/[id]/retry/route.ts`
- `components/layout/Sidebar.tsx`
- `components/layout/MobileNav.tsx`
- `components/settings/SubscriptionSettings.tsx`
- `scripts/migrate-subscriptions-to-app-metadata.mjs` *(new safe backfill utility)*
- `tests/test_subscription_entitlements.mjs`
- `tests/test_subscription_entitlements_suite.mjs`
- `tests/test_stage1_privilege_escalation.mjs` *(new)*

### Stage 2 (`0e8848c`)
- `package.json`
- `package-lock.json`

### Stage 3 (`34fffa9`)
- `supabase/migrations/10_admin_control_center.sql`
- `supabase/migrations/16_secure_website_content_view.sql` *(new)*
- `lib/admin/cms.ts`
- `tests/test_stage3_cms_draft_protection.mjs` *(new)*

### Stage 4 (`58f65ad`)
- `lib/admin/audit.ts`
- `app/api/cron/process-queue/route.ts`
- `supabase/migrations/09_document_sharing.sql`
- `supabase/migrations/17_hardening_search_path.sql` *(new)*
- `app/api/plans/route.ts`
- `app/api/profile/route.ts`
- `app/api/subscription/route.ts`
- `app/api/verify-payment/route.ts`
- `tests/test_stage4_hardening.mjs` *(new)*

---

## 3. Database Migrations Created / Updated

1. `supabase/migrations/15_authoritative_subscriptions.sql` *(New)*
   - Creates `public.user_subscriptions` and `public.verified_payments` with strict RLS (`SELECT` only for `auth.uid() = user_id`; zero client `INSERT`/`UPDATE`/`DELETE` policies; writes restricted to `service_role`).
2. `supabase/migrations/16_secure_website_content_view.sql` *(New)*
   - Revokes broad privileges on `public.website_content` from `PUBLIC, anon, authenticated`.
   - Grants column-level `SELECT (id, published_content, published_at)` on `public.website_content`.
   - Creates `public.published_website_content` view with `security_invoker = true`.
3. `supabase/migrations/17_hardening_search_path.sql` *(New)*
   - Hardens `public.set_updated_at()` with `SET search_path = ''` and `pg_catalog.now()`.
4. `supabase/migrations/09_document_sharing.sql` & `10_admin_control_center.sql` *(Updated cleanly for fresh runs)*

**Pre-Migration Logical Backup Verified:** Snapshot exported to scratch directory prior to code/migration work (`profiles`: 70 rows, `documents`: 92 rows, `document_shares`: 5 rows, `auth.users`: 70 users). Also identified that `10_admin_control_center.sql` (`admin_subscription_grants`, `admin_audit_logs`, `website_content`) has not yet been applied in the live Supabase SQL Editor.

---

## 4. Security Tests Performed

- **Stage 1 Live Auth & Tampering Tests (`tests/test_stage1_privilege_escalation.mjs`):**
  - Created ephemeral Free user via Supabase Admin API, signed in with `anon` client, executed `supabase.auth.updateUser({ data: { tier: 'elite', is_pro: true, byok_gemini_key: 'fake', manual_grant: ... } })`.
  - Verified `getUserPlanTier`, `calculateUserEntitlements`, `getServerUserTier`, and `getServerUserEntitlements` all still returned `'free'`, 100 MB storage, 5 MB file limit, and `hasAiFeatures: false`.
  - Verified authorized admin manual grant (`grantManualSubscription`), revocation (`revokeManualSubscription`), Razorpay payment promotion (`promoteUserPlan`), and expired `manual_grant` / `plan_renewal_date` reversion to `'free'`.
  - Deleted ephemeral test user cleanly.
- **Stage 1 Live HTTP E2E Tests (`next start -p 3005`):**
  - Verified tampered Free user still receives `tier: 'free'` on `GET /api/subscription`, **HTTP 403 `PLAN_UPGRADE_REQUIRED`** on `POST /api/ask`, and **HTTP 400 `FILE_SIZE_LIMIT_EXCEEDED`** on `POST /api/documents/prepare-upload` (10 MB).
  - Verified cross-origin POST to `/api/ask` returns **HTTP 403** CSRF rejection.
  - Verified `/admin` stealth-redirects unauthenticated visitors (`307 -> /`), `/api/admin/users` returns `401`, and `/api/cron/process-queue` rejects bad `CRON_SECRET` with `401`.
- **Stage 3 CMS Draft Disclosure Tests (`tests/test_stage3_cms_draft_protection.mjs`):**
  - Verified table-level privileges revoked, column-level `SELECT (id, published_content, published_at)` enforced, and `published_website_content` view excludes `draft_content` and `updated_by`.
- **Stage 4 Hardening Tests (`tests/test_stage4_hardening.mjs`):**
  - Verified PostgREST delimiter sanitization, `crypto.timingSafeEqual` usage, `SET search_path = ''`, and 500 error sanitization.

---

## 5. Before-and-After Dependency Versions

| Package | Before (Phase 1) | After (Phase 2) | Advisories Resolved |
| :--- | :--- | :--- | :--- |
| `next` | `16.3.5` | `16.4.6` | 17 Next.js advisories (incl. GHSA-vcvr-r3jv-pc5j) |
| `eslint-config-next` | `16.3.5` | `16.4.6` | Kept synchronized with Next.js |
| `zod` | `4.6.5` | `4.6.7` | GHSA-mrhx-c7xc-m3w5 (DoS memory exhaustion) |
| `sharp` | `0.35.4` | `0.35.5` | GHSA-wq5f-xc86-pv6w (`librsvg`) |
| `source-map-js` | `1.2.1` | `1.2.4` | GHSA-68fv-2mgg-jv7q (DoS) |
| `brace-expansion` | `1.1.18` / `5.0.9` | `1.1.22` / `5.1.0` | GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p, GHSA-q2hr-2g5m-vwhr |
| `minimatch` | `10.2.6` | `11.0.9` | GHSA-g3hv-75wg-m249 |

**`npm audit` Result:** `found 0 vulnerabilities` (Down from 12 vulnerabilities: 1 Critical, 4 High, 7 Moderate).

---

## 6. Tests Passed and Failed

- `npm audit`: **PASS** (`0 vulnerabilities`)
- `npx tsc --noEmit`: **PASS** (`0 errors`)
- `npm run lint -- --quiet`: **PASS** (`0 errors`, `0 warnings`)
- `npm run build` (`next build` 16.4.6 Turbopack): **PASS** (`17/17` static pages, `0` build errors)
- **All 26 Test Suites in `tests/`**: **26 / 26 PASSED, 0 FAILED**:
  - `test_admin_auth_suite.mjs` — PASS
  - `test_ask_ai_bugfixes_suite.mjs` — PASS
  - `test_ask_ai_suite.mjs` — PASS
  - `test_biometric_vault_suite.mjs` — PASS
  - `test_bulk_upload_suite.mjs` — PASS
  - `test_conversation_persistence_suite.mjs` — PASS
  - `test_deepgram_speech_suite.mjs` — PASS
  - `test_hybrid_pdf_pipeline.mjs` — PASS
  - `test_hybrid_search_relevance.mjs` — PASS
  - `test_optimization_suite.js` — PASS
  - `test_pdf_limits_suite.mjs` — PASS
  - `test_pdf_splitting_suite.mjs` — PASS
  - `test_profile_completion_suite.mjs` — PASS
  - `test_provider_evaluation_suite.mjs` — PASS
  - `test_r2_storage_suite.mjs` — PASS
  - `test_razorpay_checkout_suite.mjs` — PASS
  - `test_redirect_verification.mjs` — PASS
  - `test_seo_verification.mjs` — PASS
  - `test_sharing_system_suite.mjs` — PASS
  - `test_stage1_privilege_escalation.mjs` — PASS
  - `test_stage3_cms_draft_protection.mjs` — PASS
  - `test_stage4_hardening.mjs` — PASS
  - `test_subscription_entitlements.mjs` — PASS
  - `test_subscription_entitlements_suite.mjs` — PASS
  - `test_universal_file_system.mjs` — PASS
  - `test_vault_mfa_suite.mjs` — PASS
- **Live HTTP Security E2E Probe (`next start -p 3005`)**: **PASS** (all checks passed)

---

## 7. Existing Functionality Verified

- Auth flows, TOTP vault MFA (`AAL2`), and WebAuthn biometric vault encryption/decryption
- Free / Pro / Elite entitlements, manual grants, expiration enforcement, and Razorpay verification
- PDF upload quota/magic-bytes validation, storage optimization, large PDF wave-splitting, Gemini extraction, embeddings, hybrid search, Ask AI grounded citations, document sharing, and SEO/redirects

---

## 8. Remaining Risks

1. **In-Memory Rate Limiter on Serverless (`lib/sharing/share-service.ts`):** Still relies on per-container memory (`Map`). Recommend configuring Cloudflare WAF Rate Limiting Rules in the Cloudflare Dashboard for `/api/*`.
2. **Database DDL Pending Manual Execution in Supabase SQL Editor:** Migrations `10_admin_control_center.sql`, `15_authoritative_subscriptions.sql`, `16_secure_website_content_view.sql`, and `17_hardening_search_path.sql` must be executed in the Supabase SQL Editor by the owner.
3. **Existing Users Backfill Required Before Merging to Production:** In the live Supabase backup, 6 active Elite users currently hold their grants/billing history in `user_metadata` and `app_metadata` is empty. Running the backfill script (Step 2 below) is **mandatory before deploying this branch to Vercel**, otherwise those 6 users will temporarily see Free tier until migrated.

---

## 9. Production Deployment Instructions (Exact Order)

**Do NOT skip Step 1 or Step 2 before deploying!**

1. **Apply Pending Database Migrations in Supabase SQL Editor:**
   Run in order in Supabase Dashboard → SQL Editor:
   - `supabase/migrations/10_admin_control_center.sql`
   - `supabase/migrations/15_authoritative_subscriptions.sql`
   - `supabase/migrations/16_secure_website_content_view.sql`
   - `supabase/migrations/17_hardening_search_path.sql`
2. **Migrate Existing Active Subscriptions to `app_metadata`:**
   ```bash
   # Preview first (read-only):
   node scripts/migrate-subscriptions-to-app-metadata.mjs
   # Apply migration (copies verified billing_history & active manual grants to app_metadata):
   node scripts/migrate-subscriptions-to-app-metadata.mjs --apply
   ```
   *(Verified in dry-run: preserves all 6 active Elite users, expires the 1 expired Nov 20 grant to Free, and rejects the unverified legacy record.)*
3. **Verify Vercel Environment Variables:**
   - Ensure `ADMIN_EMAILS`, `CRON_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, `RAZORPAY_KEY_SECRET` are configured on Vercel.
4. **Merge & Deploy:**
   ```bash
   git checkout main
   git merge --no-ff security/phase2-remediation
   git push origin main
   ```

---

## 10. Rollback Instructions

1. **Code Rollback:**
   If any issue appears after merging, revert `main` to pre-Phase-2 commit `f99aefa`:
   ```bash
   git checkout main
   git revert -m 1 HEAD
   git push origin main
   ```

2. **Subscription Backfill Rollback:**
   When `--apply` runs, `scripts/migrate-subscriptions-to-app-metadata.mjs` automatically writes a pre-backfill snapshot (`backups/pre_backfill_<timestamp>.json`). To restore original `user_metadata` and `app_metadata` before rolling back code:
   ```bash
   # Preview restore:
   node scripts/migrate-subscriptions-to-app-metadata.mjs --restore=backups/pre_backfill_<timestamp>.json
   # Apply restore:
   node scripts/migrate-subscriptions-to-app-metadata.mjs --restore=backups/pre_backfill_<timestamp>.json --apply
   ```

3. **Database Migration Rollback (Supabase SQL Editor — non-destructive to core user tables):**
   ```sql
   -- Rollback Migrations 17, 16, 15, and 10 if needed:
   DROP VIEW IF EXISTS public.published_website_content;
   DROP TABLE IF EXISTS public.verified_payments;
   DROP TABLE IF EXISTS public.user_subscriptions;
   DROP TABLE IF EXISTS public.website_content;
   DROP TABLE IF EXISTS public.admin_subscription_grants;
   DROP TABLE IF EXISTS public.admin_user_activity;
   DROP TABLE IF EXISTS public.admin_audit_logs;
   ```
   *(All core application tables — `profiles`, `documents`, `document_pages`, `document_chunks`, `document_shares`, `biometric_credentials`, `biometric_leases` — remain completely untouched.)*
