import { NextResponse }  from 'next/server'
import type { NextRequest } from 'next/server'
import { dbError } from '@/lib/api-error'
import { generateCode, normaliseCode } from '@/lib/utils/codeGen'
import { attributeSignup } from '@/lib/partner/attribution'
import { notifySuperAdminsOfOnboarding } from '@/lib/email/signupAlert'
import { countryCodeFromName, getCountry, isValidCountry, DEFAULT_COUNTRY } from '@/lib/locale/countries'

export async function POST(request: NextRequest) {
  try {
    const { createClient: createSupabaseClient } = await import('@supabase/supabase-js')
    const { createClient } = await import('@/lib/supabase/server')

    const supabase      = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

    // ── Email verification gate ───────────────────────────────────────────────
    // OAuth providers (Google, Microsoft) set email_confirmed_at automatically.
    // Magic-link users also get it set on first click.
    // Email+password signups must complete the OTP step first.
    const isEmailConfirmed = !!user.email_confirmed_at
    const isOtpVerified    = user.user_metadata?.email_otp_verified === true
    if (!isEmailConfirmed && !isOtpVerified) {
      return NextResponse.json({ error: 'Please verify your email address before creating an organisation' }, { status: 403 })
    }

    const body = await request.json()
    const { name, org_name, industry, team_size, phone, referral_code: rawReferralCode, how_did_you_hear, role_title, country, practice_type, years_in_practice, current_tool, pain_point } = body
    if (!org_name?.trim()) return NextResponse.json({ error: 'Organisation name required' }, { status: 400 })

    // ── Phone validation (required for org creators — identity anchor) ────────
    const cleanPhone = (phone as string | undefined)?.trim() || null
    if (!cleanPhone) {
      return NextResponse.json({ error: 'Phone number is required to create an organisation' }, { status: 400 })
    }
    // Basic E.164-style check: optional +, then 7–20 characters.
    // 15 was the E.164 digit maximum used as a character maximum, so any
    // grouped international number spent its budget on spaces and brackets:
    // '+61 412 345 678' was exactly 15 and only just fit, and
    // '+61 (0)2 1234 5678' was rejected outright.
    if (!/^\+?[\d\s\-().]{7,20}$/.test(cleanPhone)) {
      return NextResponse.json({ error: 'Please provide a valid phone number with country code' }, { status: 400 })
    }

    // ── Which country is this org in? ───────────────────────────────────────
    // The wizard has collected this since launch and filed it under
    // marketing_data as a display string, which nothing reads. Resolve it to
    // an ISO code here so it can be stored on the org below, and so the
    // decisions that depend on it stop guessing.
    const ipCountryHeader =
      request.headers.get('x-vercel-ip-country') ??
      request.headers.get('cf-ipcountry') ?? ''
    const orgCountry =
      countryCodeFromName(country) ??
      (isValidCountry(ipCountryHeader) ? ipCountryHeader.toUpperCase() : null) ??
      DEFAULT_COUNTRY

    const admin = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false }, global: { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY!, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY!}` } } }
    )

    // ── Phone uniqueness: ensure this phone isn't already registered to another account ──
    const { data: existingPhoneUser } = await admin
      .from('users')
      .select('id')
      .eq('phone_number', cleanPhone)
      .neq('id', user.id)
      .maybeSingle()

    if (existingPhoneUser) {
      return NextResponse.json({ error: 'This phone number is already registered to another account. Each phone number can only be associated with one account.' }, { status: 409 })
    }

    // Upsert user profile — prefer the name the user explicitly typed over OAuth metadata
    const resolvedName =
      (name as string | undefined)?.trim() ||
      user.user_metadata?.full_name ||
      user.user_metadata?.name ||
      (user.user_metadata?.given_name && user.user_metadata?.family_name
        ? `${user.user_metadata.given_name} ${user.user_metadata.family_name}`
        : null) ||
      user.user_metadata?.given_name ||
      user.email?.split('@')[0]?.replace(/[._]/g, ' ')?.replace(/\b\w/g, (l: string) => l.toUpperCase()) ||
      'User'
    await admin.from('users').upsert({
      id:                user.id,
      email:             user.email ?? '',
      name:              resolvedName,
      avatar_url:        user.user_metadata?.avatar_url ?? null,
      phone_number:      phone?.trim() || null,
      // Consent, not inference. Typing a phone number into a signup form is
      // not agreement to be messaged on WhatsApp. Outside India it is also an
      // unsolicited commercial message under laws such as Australia's Spam
      // Act 2003, and the MSG91 templates are registered for Indian traffic
      // and would not deliver anyway. India keeps the existing behaviour so
      // the current funnel is untouched; everywhere else starts opted out and
      // can opt in from Settings → Profile.
      whatsapp_opted_in: orgCountry === 'IN' && !!(phone?.trim()),
    }, { onConflict: 'id' })

    // Generate unique slug
    const base = org_name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    const slug = `${base}-${Date.now().toString(36)}`

    // Generate org codes
    const orgReferralCode = generateCode(8)
    const orgJoinCode     = generateCode(8)

    // Guard: prevent creating a duplicate org with the same name for this user
    const { data: existingOrgs } = await admin
      .from('org_members')
      .select('organisations(name)')
      .eq('user_id', user.id)
      .eq('role', 'owner')
    const duplicate = (existingOrgs ?? []).some(
      (m: any) => (m.organisations?.name ?? '').trim().toLowerCase() === org_name.trim().toLowerCase()
    )
    if (duplicate) {
      return NextResponse.json({ error: 'You already have an organisation with this name. Please choose a different name.' }, { status: 409 })
    }

    // Only the user's very first org gets a 14-day Pro trial.
    // Subsequent orgs start on free to prevent trial gaming.
    const { count: ownedOrgCount } = await admin
      .from('org_members')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('role', 'owner')
    const isFirstOrg = (ownedOrgCount ?? 0) === 0

    // Hard cap: max 3 owned orgs per account (prevents org farming)
    if ((ownedOrgCount ?? 0) >= 3) {
      return NextResponse.json({ error: 'You have reached the maximum of 3 organisations per account. Please contact support if you need more.' }, { status: 429 })
    }

    // ── One active trial per phone number ──────────────────────────────────────
    // If this is the user's first org (would be trialing), ensure no OTHER account
    // sharing this phone already owns a trialing org — prevents multi-account farming.
    if (isFirstOrg) {
      // Find any other user who has this phone and owns a trialing org
      const { data: samePhoneOwners } = await admin
        .from('org_members')
        .select('user_id, organisations!inner(status)')
        .eq('role', 'owner')
        .eq('organisations.status', 'trialing')

      if (samePhoneOwners) {
        const ownerIds = samePhoneOwners.map((m: any) => m.user_id).filter((id: string) => id !== user.id)
        if (ownerIds.length > 0) {
          const { data: phoneConflict } = await admin
            .from('users')
            .select('id')
            .in('id', ownerIds)
            .eq('phone_number', cleanPhone)
            .limit(1)
            .maybeSingle()
          if (phoneConflict) {
            return NextResponse.json({ error: 'A trial organisation is already active for this phone number. Only one trial is allowed per phone number.' }, { status: 409 })
          }
        }
      }
    }

    const now         = new Date()
    const trialEndsAt = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString()
    const { data: org, error: orgErr } = await admin.from('organisations').insert({
      name: org_name.trim(), slug,
      plan_tier:            isFirstOrg ? 'pro'        : 'free',
      status:               isFirstOrg ? 'trialing'   : 'active',
      trial_started_at:     isFirstOrg ? now.toISOString() : null,
      trial_ends_at:        isFirstOrg ? trialEndsAt  : null,
      trial_extension_days: 0,
      referral_code: orgReferralCode,
      join_code: orgJoinCode,
      industry: industry || null, team_size: team_size || null,
      marketing_data: {
        how_did_you_hear:  how_did_you_hear  || null,
        role_title:        role_title        || null,
        country:           country           || null,
        practice_type:     practice_type     || null,
        years_in_practice: years_in_practice || null,
        current_tool:      current_tool      || null,
        pain_point:        pain_point        || null,
      },
    }).select('id').single()
    if (orgErr) return NextResponse.json(dbError(orgErr, 'onboarding'), { status: 500 })

    // ── Store the org's country ─────────────────────────────────────────────
    // Until now no org_settings row existed after signup, so the country came
    // from an IP sniff at read time. A firm abroad saw its own currency until
    // someone saved an unrelated setting — at which point org_settings gained
    // a row, the column default '{"country": "IN"}' landed, and the whole
    // workspace switched to rupees with no warning. Which currency you saw
    // depended on which settings page you happened to open first. Writing the
    // row here is what stops that.
    const { error: localeErr } = await admin.from('org_settings')
      .upsert({ org_id: org.id, locale: { country: orgCountry } }, { onConflict: 'org_id' })
    // Not fatal: a wrong currency is two clicks to fix in Settings →
    // Organisation, a failed signup leaves them with no product at all.
    if (localeErr) console.error('[onboarding] could not store org country', localeErr.message)

    // ── Apply referral code — full anti-abuse validation ──────────────────────
    if (rawReferralCode) {
      const inputCode = normaliseCode(rawReferralCode)
      const { data: referrerOrg } = await admin
        .from('organisations')
        .select('id, trial_ends_at, trial_extension_days, status')
        .eq('referral_code', inputCode)
        .single()

      const MAX_EXTENSION_DAYS = 42
      const alreadyExtended    = referrerOrg?.trial_extension_days ?? 0
      const baseEligible =
        referrerOrg &&
        referrerOrg.id !== org.id &&
        referrerOrg.status === 'trialing' &&
        alreadyExtended < MAX_EXTENSION_DAYS

      if (baseEligible) {
        // Layer A: user-ID self-referral (same account in referrer org)
        const { data: userIdOverlap } = await admin
          .from('org_members')
          .select('id')
          .eq('org_id', referrerOrg.id)
          .eq('user_id', user.id)
          .maybeSingle()

        // Layer B: phone-based self-referral
        // Check if the calling user's phone matches any member of the referrer org
        let phoneInReferrer = false
        if (!userIdOverlap && cleanPhone) {
          const { data: referrerMemberIds } = await admin
            .from('org_members')
            .select('user_id')
            .eq('org_id', referrerOrg.id)
          const rids = (referrerMemberIds ?? []).map((m: any) => m.user_id)
          if (rids.length > 0) {
            const { data: phoneMatch } = await admin
              .from('users')
              .select('id')
              .in('id', rids)
              .eq('phone_number', cleanPhone)
              .limit(1)
              .maybeSingle()
            phoneInReferrer = !!phoneMatch
          }
        }

        // Layer C: circular ring (referrer has already redeemed from this new org — impossible
        // at signup since the org was just created, but guard for future-proofing)
        const { data: circularCheck } = await admin
          .from('referral_redemptions')
          .select('id')
          .eq('referrer_org_id', org.id)
          .eq('redeemer_org_id', referrerOrg.id)
          .maybeSingle()

        if (!userIdOverlap && !phoneInReferrer && !circularCheck) {
          const extensionDays = Math.min(7, MAX_EXTENSION_DAYS - alreadyExtended)
          const newTrialEnds  = new Date(
            Math.max(new Date(referrerOrg.trial_ends_at).getTime(), Date.now()) +
            extensionDays * 24 * 60 * 60 * 1000
          ).toISOString()

          await Promise.all([
            admin.from('organisations').update({
              trial_ends_at:        newTrialEnds,
              trial_extension_days: alreadyExtended + extensionDays,
            }).eq('id', referrerOrg.id),
            admin.from('referral_redemptions').insert({
              referrer_org_id:      referrerOrg.id,
              redeemer_org_id:      org.id,
              extension_days:       extensionDays,
              redeemer_owner_phone: cleanPhone,
            }),
          ])
        }
      }
    }

    // ── Partner-portal MSME referral: attribute by EMAIL, not referral code ────
    // The referral code lives in sessionStorage on upfloat.co, but an OAuth
    // signup usually finishes onboarding on the msme.upfloat.co subdomain —
    // a different origin — so the code is gone by the time we get here. The
    // invited EMAIL always survives, so we match on that instead. This both
    // marks the invite as signed_up (fixes the partner dashboard stuck on
    // "Invited") and tells us to send this user to /msme rather than the task
    // manager. Exactly ONE partner is credited (see attributeSignup) so two
    // partners inviting the same email can never double-pay commission — the
    // partner whose code the user actually used wins, else the last inviter.
    let preferMsmePartnerId: string | null = null
    if (rawReferralCode) {
      const { data: codePartner } = await admin
        .from('standalone_partners')
        .select('id')
        .eq('referral_code', normaliseCode(rawReferralCode))
        .maybeSingle()
      preferMsmePartnerId = (codePartner as any)?.id ?? null
    }
    const msmeReferral = user.email
      ? await attributeSignup(admin, user.email, 'msme', preferMsmePartnerId)
      : false

    // ── Product-scoped mailers ────────────────────────────────────────────────
    // Record that this person signed up through MSME so they never receive
    // upFloat task-manager usage email (task assigned, digests, approvals…).
    // Promotional email still reaches them — that's how we cross-sell the app.
    // Guarded twice: only on the user's FIRST org, and only when their product
    // is still the default 'app', so an existing app user is never downgraded.
    const hint = typeof body.signup_product === 'string' ? body.signup_product : 'app'
    const resolvedProduct = msmeReferral ? 'msme' : (hint === 'msme' ? 'msme' : 'app')
    if (resolvedProduct === 'msme' && isFirstOrg) {
      await admin.from('users')
        .update({ signup_product: 'msme' })
        .eq('id', user.id)
        .eq('signup_product', 'app')
    }

    // Add owner member
    await admin.from('org_members').insert({ org_id: org.id, user_id: user.id, role: 'owner', is_active: true })

    // Create default workspace
    await admin.from('workspaces').insert({ org_id: org.id, name: 'My workspace', color: '#0d9488', is_default: true, created_by: user.id })

    // ── Switch the CA Compliance module on for accounting practices ──────────
    //
    // Without this, every new firm starts with ca_compliance_mode OFF. The flag
    // has no row in org_feature_settings, useOrgSettings falls back to false,
    // and the sidebar hides six items: CA Compliance, DSC Expiry, Notices,
    // Pending Docs, Annual Calendar, and Missed Tasks (that last one is also
    // manager-gated, so a member sees five). The statutory task catalogue
    // -- the one reason a CA firm would pick this over a generic task manager --
    // is invisible for the whole 14-day trial, during which they decide whether
    // to pay. The dashboard setup guide meanwhile marks "Set up CA Compliance"
    // as START HERE and links to a page with no way back to it from the nav.
    //
    // The default of false was right when the module shipped: an existing firm
    // should not find an unexplained page in its sidebar one morning. That
    // reasoning never applied to an org being created right now, and this only
    // runs at creation, so no existing org is touched.
    //
    // Targeted, not blanket. role_title and industry are already collected on
    // the signup form and, until now, written to marketing_data and never read
    // again. A plumbing business that signs up should not get GST return
    // tracking in its sidebar, so only an accounting signup is switched on.
    //
    // No plan problem: isFirstOrg grants plan_tier 'pro' on a 14-day trial, and
    // ca_compliance_mode requires 'pro'. A second org (plan 'free') would see
    // the nav item and hit the paywall on use, so it is left off there.
    // Exact values from the signup form (ROLE_OPTIONS / INDUSTRIES in
    // app/onboarding/page.tsx), not a pattern. A regex over a free-text-ish
    // field matches by accident -- a case-insensitive /CA/ also hits
    // "Vacation" -- and it fails in the wrong direction: a business that
    // never asked for GST tracking finds it in its sidebar. Exact options
    // fail CLOSED: if the form's wording changes the module stays off and
    // someone notices, rather than switching on for every signup.
    const ACCOUNTING_ROLES = ['CA / Chartered Accountant', 'CPA / Tax Professional']
    const isAccountingSignup =
      hint !== 'msme' &&
      (ACCOUNTING_ROLES.includes(role_title ?? '') || industry === 'Accounting & Finance')

    // And only where a statutory catalogue actually exists. The sole one
    // shipped is ICAI's, so switching this on for an Australian or US
    // practice hands them GSTR-3B, TDS 26Q and ITR on day one — see
    // complianceCatalogue in lib/locale/countries.ts.
    const hasStatutoryCatalogue = getCountry(orgCountry).complianceCatalogue === 'icai'

    if (isAccountingSignup && isFirstOrg && hasStatutoryCatalogue) {
      // upsert, not insert: the same shape app/api/coupon/route.ts already uses,
      // so a coupon applied later cannot collide with this row.
      const { error: featErr } = await admin.from('org_feature_settings')
        .upsert(
          { org_id: org.id, feature_key: 'ca_compliance_mode', is_enabled: true },
          { onConflict: 'org_id,feature_key' }
        )
      // Deliberately not fatal. A firm whose sidebar is missing one module is a
      // worse product; a firm whose signup failed outright has no product. The
      // toggle stays available in Settings -> Features either way.
      if (featErr) console.error('[onboarding] could not enable ca_compliance_mode', featErr.message)
    }

    // Fire welcome email sequence (welcome now + day-2 follow-up via Inngest)
    try {
      const { inngest: inngestClient } = await import('@/lib/inngest/client')
      await inngestClient.send({
        name: 'user/welcome',
        data: {
          userId:    user.id,
          userEmail: user.email ?? '',
          userName:  resolvedName,
          orgName:   org_name.trim(),
          orgId:     org.id,
          trialDays: isFirstOrg ? 14 : 0,
        },
      })
    } catch (e) {
      // Non-fatal — don't fail org creation if Inngest is unavailable
      console.error('[onboarding] Failed to fire user/welcome event:', e)
    }

    // Tell super admins, WITH the phone number. The signup alert fired earlier,
    // the moment the login was created, and could only report an email address
    // — the phone is asked for here. Placed after the org row exists so a failed
    // creation never produces an alert for an org that does not exist.
    // notifySuperAdminsOfOnboarding swallows its own errors.
    await notifySuperAdminsOfOnboarding(
      { email: user.email, name: resolvedName, phone: phone?.trim() || null },
      { name: org_name.trim(), industry: industry || null, teamSize: team_size || null, country: country || null },
    )

    return NextResponse.json({ success: true, org_id: org.id, msme_referral: msmeReferral }, { status: 201 })
  } catch (err: any) {
    return NextResponse.json(dbError(err, 'onboarding'), { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({ status: 'ok' })
}
