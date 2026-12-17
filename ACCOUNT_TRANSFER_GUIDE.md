# Planora — Full Account Transfer Guide

**Purpose:** Transfer every service that powers sng-adwisers.com from one Google account (or email) to another professional email.  
**When to use:** You're moving from a personal Gmail to a professional domain email (e.g. `saksham@sngadvisers.com`).  
**Estimated time:** 3–5 hours spread over 2 days (some steps need 24-hour propagation).

---

## Before You Start

1. Create the new professional email account first and confirm it receives mail.
2. Go through this guide **in order** — later steps depend on earlier ones.
3. Keep both email accounts accessible throughout the migration.
4. Do this on a **weekday morning IST** when traffic is lowest.

---

## Step 1 — Supabase (Database + Auth)

Supabase holds all user data, the `issue_reports` table, `content_queue`, compliance tasks, and everything else.

### 1a. Add new email as org owner

1. Log in to [supabase.com](https://supabase.com) with the **old** Google account.
2. Click your org name (top-left) → **Org Settings** → **Members**.
3. Click **Invite member**, enter the new email, select **Owner** role.
4. Accept the invite from the new email's inbox.

### 1b. Transfer ownership

1. In Org Settings → Members, find the old account → change role to **Member**.
2. From the **new** email account, go to Org Settings → Members → set new email to **Owner**.
3. Remove the old email entirely (click the trash icon next to it).

### 1c. Update Auth settings

1. In Supabase Dashboard → **Authentication** → **URL Configuration**:
   - Site URL: `https://sng-adwisers.com` ← confirm this is still correct
   - Redirect URLs: add the new email's Supabase callback if any custom flow uses it.

### 1d. Update Auth Providers

1. Go to **Authentication** → **Providers** → **Google**.
2. Note the existing Client ID and Client Secret — you'll update these in Step 3.

> **Nothing in the database changes** — this is purely an account ownership transfer. No data loss risk.

---

## Step 2 — Google Cloud Console (OAuth Credentials)

The Google login button on sng-adwisers.com uses a Google Cloud project. Transfer it to the new account.

### 2a. Add new account as owner to the Cloud project

1. Go to [console.cloud.google.com](https://console.cloud.google.com) with the **old** Google account.
2. Select your project (likely named "Planora" or "SNG Advisers").
3. Left menu → **IAM & Admin** → **IAM**.
4. Click **+ Grant access** → enter the new email → role = **Owner**.
5. Click Save.

### 2b. Verify in new account

1. Log out, log into Cloud Console with the **new** email.
2. You should see the same project in the project list.
3. Confirm you can access **APIs & Services** → **Credentials** and see the OAuth 2.0 Client ID.

### 2c. Update OAuth consent screen (if needed)

1. **APIs & Services** → **OAuth consent screen**.
2. Update the support email and developer contact email to the new address.

### 2d. Remove old owner (after confirming access works)

1. Back in IAM, find the old email → click the pencil icon → remove the Owner role.

> **The Client ID and Client Secret do NOT change** — existing OAuth logins continue to work. No env var update needed for Google.

---

## Step 3 — Microsoft Azure (OAuth for Microsoft login)

### 3a. Add new account as owner

1. Go to [portal.azure.com](https://portal.azure.com) with the **old** Microsoft account.
2. Search for **Azure Active Directory** → **App registrations**.
3. Click on the Planora app.
4. Left menu → **Owners** → **Add owners** → add the new email as owner.

### 3b. Transfer subscription (if you have a paid Azure plan)

1. Azure Portal → **Subscriptions** → select subscription.
2. **Transfer billing ownership** → follow the wizard.
3. This requires the new email to have an Azure account.

### 3c. Update app reply URLs if email changes

1. App registrations → Planora app → **Authentication**.
2. Confirm redirect URIs still point to `https://sng-adwisers.com/auth/callback`.
3. No changes needed if the domain stays the same.

---

## Step 4 — Vercel (Hosting)

sng-adwisers.com is deployed on Vercel.

### 4a. Invite new account to the team

1. Log in to [vercel.com](https://vercel.com) with the **old** account.
2. Top-right → your team name → **Settings** → **Members**.
3. Click **Invite** → new email → role **Owner**.
4. Accept from new email.

### 4b. Transfer billing

1. Team Settings → **Billing** → update the billing email to the new address.
2. Add a payment method under the new account if needed.

### 4c. Make new account the primary owner

1. In Members, set new email to **Owner**.
2. Set old email to **Member**, then remove after confirming full access.

### 4d. Update Environment Variables (critical)

1. In Vercel → your project → **Settings** → **Environment Variables**.
2. Re-enter any secret that you need to rotate (you don't need to change them, but now's a good time to audit):
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `RESEND_API_KEY`
   - `INNGEST_SIGNING_KEY`
   - `INNGEST_EVENT_KEY`
   - `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`
   - `OPENAI_API_KEY` (all five AI features; optional `OPENAI_MODEL` / `OPENAI_MODEL_FAST` override the defaults)
   - `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY` (MSME payments)
   - `NEXT_PUBLIC_APP_URL` (set to `https://sng-adwisers.com`)
   - `GSTIN_API_KEY` (Surepass, optional — for GSTIN auto-fill)
   - All n8n / social API keys

---

## Step 5 — Brevo (Transactional Email)

> ⚠️ **This step used to say Resend. The provider is Brevo (formerly Sendinblue).**
> `lib/email/resend.ts` kept its old filename and still exports a `resend.emails.send(...)`
> facade, but it posts to `api.brevo.com` and reads `BREVO_API_KEY`. **There is no Resend
> account to transfer.** The `resend` npm package is still in `package.json` but is never
> imported.

All outbound mail goes through Brevo — team invites, compliance alerts, digests, task
reminders, MSME vendor chasers, and marketing.

### 5a. Add new email to the Brevo account

1. Log in to [app.brevo.com](https://app.brevo.com) with the old email.
2. **Settings** → **Users** → **Invite a user**, with full/admin rights.

### 5b. Transfer ownership

1. Accept the invite from the new email.
2. Old account: **Settings** → **Users** → make the new email the account owner.
3. Remove the old email once the new one is confirmed working.

### 5c. Verify the sending domain

1. Brevo → **Senders, Domains & Dedicated IPs** → **Domains**.
2. Confirm `upfloat.co` is still authenticated (SPF, DKIM, DMARC all green).
3. If it shows unauthenticated, re-add the DNS records shown there at the registrar.

### 5d. Rotate the API key

1. Brevo → **SMTP & API** → **API Keys** → generate a new key.
2. Update `BREVO_API_KEY` in Vercel (all environments) and redeploy.
3. Delete the old key.

### 5e. Re-point the bounce webhook

1. Brevo → **Transactional** → **Settings** → **Webhooks**.
2. Confirm the URL is `https://upfloat.co/api/msme/bounce-webhook`.
3. Confirm `BREVO_WEBHOOK_SECRET` in Vercel matches.

> **Watch the free-plan cap.** Brevo's free tier allows 300 emails/day and returns **402**
> once exhausted — `lib/email/resend.ts` logs this explicitly. If mail stops mid-morning,
> check the quota before debugging code.

### 5f. Leave `MARKETING_FROM_EMAIL` unset

Bulk marketing has its own sender identity so a campaign complaint cannot damage
deliverability of the transactional mail that chases customers' vendors. It falls back to
`FROM_EMAIL` when unset. **Keep it unset** until the new owner has a marketing subdomain
with SPF/DKIM/DMARC published and warmed up.

---

## Step 6 — Inngest (Background Jobs)

Inngest handles recurring task spawning, email digests, and notification delivery.

### 6a. Transfer account

Inngest doesn't have a built-in team transfer today. Options:

**Option A (recommended): Recreate credentials**
1. Log into [inngest.com](https://app.inngest.com) with the **new** email (create account if needed).
2. Create a new Inngest app.
3. Get new `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` from the new account.
4. Update these in Vercel environment variables.
5. Redeploy (Vercel → your project → **Deployments** → **Redeploy**).
6. Verify the Inngest dashboard shows functions registered.

**Option B: Contact Inngest support**
1. Email support@inngest.com requesting ownership transfer.
2. Provide old email, new email, and app name.

---

## Step 7 — Cloudflare R2 (File Storage)

R2 holds uploaded attachments, compliance documents, and images.

### 7a. Add new email to Cloudflare account

1. Log into [dash.cloudflare.com](https://dash.cloudflare.com) with the old email.
2. Top-right → **Manage Account** → **Members** → **Invite Member**.
3. Enter new email → role: **Administrator**.

### 7b. Transfer ownership

1. Accept invite from new email.
2. Cloudflare only allows one Super Administrator. To change it:
   - Go to **Manage Account** → **Members**.
   - Promote new email to **Super Administrator**.
   - This will automatically demote the old email.

### 7c. Rotate R2 API tokens (optional but recommended)

1. **R2** → **Manage R2 API Tokens** → create a new token for the new account.
2. Update `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` in Vercel.
3. Delete the old token.

> **Files in the bucket are unaffected** — no data migration needed.

---

## Step 8 — Cashfree — ⚠️ NOT APPLICABLE, SKIP

> **Cashfree is not used.** Grepped the entire codebase on 2026-12-17: there is **no
> reference to Cashfree anywhere**, and no `CASHFREE_*` environment variable is read by
> any file. This step described a planned integration that was never shipped, or one since
> removed.
>
> **Razorpay is the only payment provider** — including for MSME pack purchases. See
> Step 9. If a Cashfree merchant account exists, it is unused by this application and can
> be closed independently.

---

## Step 9 — Razorpay (Payments — all of it, including MSME)

Razorpay accounts are KYC-linked to the business entity. This is the most involved step.

### 8a. Check if business entity changes

- If the company/proprietorship stays the same → you may just need to update the email.
- If moving to a different legal entity → full account re-creation required.

### 8b. Update primary email (same entity)

1. Log into [dashboard.razorpay.com](https://dashboard.razorpay.com).
2. **Settings** → **Profile** → **Account Email** → update to new email.
3. Razorpay will send a verification link to both old and new emails.
4. Verify from the new email.

### 8c. Update webhook endpoints (if they reference your email)

1. Razorpay Dashboard → **Settings** → **Webhooks**.
2. Confirm all webhooks still point to `https://sng-adwisers.com/api/webhooks/razorpay`.
3. No changes needed if the domain is the same.

### 8d. Update API keys in Vercel if you rotate them

1. Razorpay Dashboard → **Settings** → **API Keys** → regenerate if needed.
2. Update `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in Vercel env vars.

---

## Step 9 — n8n (Automation Flows)

n8n runs the content pipeline and community operations workflows.

### 9a. If self-hosted n8n

No account transfer needed — you own the server. Just:
1. Update any credentials that reference the old email (e.g. Resend sender address in HTTP nodes).
2. Update `FROM_EMAIL` environment variable in n8n if applicable.

### 9b. If using n8n Cloud

1. Log into [n8n.cloud](https://n8n.cloud) → **Settings** → **Profile** → update email.
2. Or: export all workflows → create new account with new email → import workflows.

**To export all workflows:**
1. n8n → left panel → **Workflows** → select all → **Export**.
2. This downloads JSON files — the same format as in `n8n-flows/` in the codebase.

**To import into new account:**
1. New n8n account → **Workflows** → **Import** → upload each JSON file.
2. Re-enter all credentials (Supabase, Claude API, LinkedIn, Instagram, etc.) in the new n8n credentials manager.

---

## Step 10 — Domain & DNS (sng-adwisers.com)

The domain itself doesn't need to change. But confirm who controls the registrar login.

### 10a. Find your domain registrar

1. Go to [who.is](https://who.is) and search `sng-adwisers.com` to see the registrar.
2. Common registrars: GoDaddy, Namecheap, Google Domains (now Squarespace).

### 10b. Update registrar account email

1. Log into the registrar with old credentials.
2. Account Settings → update email to the new professional address.
3. Verify from new email.

### 10c. Verify DNS records are intact

After the transfer, confirm these DNS records exist (the ones Vercel and Resend need):

```
Type   Name                   Value
A      @                      76.76.21.21   (Vercel)
CNAME  www                    cname.vercel-dns.com
TXT    @                      "v=spf1 include:..."  (for Resend/email)
CNAME  resend._domainkey      [your Resend DKIM record]
TXT    _dmarc                 "v=DMARC1; p=none; ..."
```

---

## Step 11 — GitHub Repository (Source Code)

### 11a. Transfer repo to new account

1. Go to the repo on GitHub → **Settings** → scroll to bottom → **Danger Zone** → **Transfer**.
2. Enter repo name to confirm → enter new GitHub username.
3. The new account must have a GitHub account.

### 11b. Update Vercel GitHub integration

After repo transfer, Vercel's GitHub connection may break:
1. Vercel → project → **Settings** → **Git** → **Disconnect** → **Connect** to the same repo under the new account.
2. Redeploy to confirm CI/CD still works.

---

## Step 12 — Identities baked into the app

Re-verified 2026-12-17. **Most of this step is already done** — the complaints routes now
resolve the admin via `isSuperAdminEmail()` from `lib/utils/superAdmin.ts`, reading the
comma-separated `SUPER_ADMIN_EMAIL` env var. Set that in Vercel and those are handled.

### 12a. ⚠️ `GHOST_ADMIN_USER_ID` — do this first

The Supabase auth UUID in this variable gets synthetic **`admin` membership in every
organisation**, and `app/api/team/route.ts` hides it from member lists so customers cannot
see it. Nothing is logged when it is used.

**If this is not repointed, the previous owner retains silent read access to every
customer's data after the transfer.** This is the single most important step in this guide.

1. Vercel → Environment Variables → set `GHOST_ADMIN_USER_ID` to the **new** owner's
   Supabase auth UUID (Supabase → Authentication → Users), or clear it to disable the
   capability entirely.
2. Redeploy. It is read at request time, so nothing works until a deploy lands.

### 12b. ⚠️ `EMAIL_ACTION_SECRET` — it must be set, or task emails stop

As of 2026-12-17 the app **refuses to sign** when this is missing in production, instead
of falling back to a development secret committed in this repo. That is the safe
direction, but it means an unset value is now an outage rather than a quiet
vulnerability: `MissingSigningSecretError` is thrown and task-assignment emails fail.

1. Confirm `EMAIL_ACTION_SECRET` exists in Vercel for **Production** (and Preview).
2. Rotate it on transfer: `openssl rand -base64 32`.

Rotating invalidates action links in already-sent emails up to 7 days old. Recipients see
the error page and can still act in the app — acceptable.

### 12c. ⚠️ `SUPER_ADMIN_EMAIL` — it is now who receives user bug reports

`app/api/report-issue/route.ts` used to email a hardcoded personal Gmail. It now reads
`superAdminEmails()`. **If `SUPER_ADMIN_EMAIL` is blank, nobody is emailed** — the report
is still stored in `issue_reports` and visible at `/complaints`, and the route logs an
error naming the report id, but no notification goes out.

Set it to the new owner's address (comma-separated for several people). The same variable
gates every `/api/admin/*` route and the complaints dashboard, so it is needed regardless.

Verify no personal address survives anywhere in the application code:

```powershell
Select-String -Path app,lib,components -Include *.ts,*.tsx -Pattern "gmail\.com" -Recurse
```

### 12d. n8n flows

These four still contain the old address. They are marketing/content automation, not part
of the app, so they are only relevant if the new owner keeps them running:

- `n8n-flows/01-content-generation.json`
- `n8n-flows/03-community-operations.json`
- `n8n-flows/04-video-generation.json`
- `n8n-flows/05-launch-video.json`

### 12e. Secrets to rotate on transfer

All in Vercel → Environment Variables. See [`.env.example`](.env.example) for what each
one does:

`SUPABASE_SERVICE_ROLE_KEY` · `EMAIL_ACTION_SECRET` · `CRON_SECRET` ·
`MSME_INTERNAL_SECRET` · `NOTICE_INGEST_SECRET` · `BREVO_API_KEY` ·
`BREVO_WEBHOOK_SECRET` · `RAZORPAY_KEY_SECRET` · `RAZORPAY_WEBHOOK_SECRET` ·
`R2_SECRET_ACCESS_KEY` · `OPENAI_API_KEY` · `UPSTASH_REDIS_REST_TOKEN` ·
`INNGEST_SIGNING_KEY` · `MSG91_AUTH_KEY` · `GSTIN_API_KEY`

---

## Post-Transfer Checklist

Run through these after completing all steps:

- [ ] Login with Google works on sng-adwisers.com
- [ ] Login with Microsoft works
- [ ] Email+password login works
- [ ] Password reset email arrives and links to the reset-password page
- [ ] Complaint filed → admin email received at the new address
- [ ] Team invite email sends successfully (Resend working)
- [ ] File upload works (R2 configured)
- [ ] Recurring task spawn works (Inngest working — check Inngest dashboard)
- [ ] Razorpay webhook fires on test payment
- [ ] n8n flows active and running (check execution history)
- [ ] Domain resolves correctly (`https://sng-adwisers.com`)
- [ ] SSL certificate valid (Vercel handles this automatically)

---

## Emergency Rollback

If something breaks after the transfer:
1. Re-add the old email as Owner to Supabase and Vercel immediately.
2. The old email will still have access if you haven't removed it yet (do the removal last).
3. Old API keys and credentials still work until you explicitly rotate them.
4. DNS changes propagate in 0–48 hours — keep the old config backed up.

---

*Last updated: May 2026 · Planora v1.0*
