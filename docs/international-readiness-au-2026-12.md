# International readiness audit — onboarding an Australian CPA

**Date:** 2026-12-21
**Scope:** every path an Australia-based CPA touches in the main app — sign-in,
invite/join, onboarding, the localisation layer, billing, crons, and the
India-specific modules.
**Method:** static read of the repository. No code was changed. The app cannot
be run locally (only `.env.example` exists), and every authenticated screen sits
behind a login a preview cannot pass, so **nothing here was visually verified in
a browser.**

There are two very different scenarios and they do not share a risk profile:

| Scenario | Verdict |
|---|---|
| **A — joins your existing org as an invited team member** | **Good to go.** One cosmetic issue, one consent issue. |
| **B — signs up and creates their own Australian firm** | **Was not good to go.** Three blockers on the money path. |

---

## Status, as of 2026-12-21

The findings below are kept as the record of what was wrong. This table is
what is true now.

| # | Finding | Status |
|---|---|---|
| A1 | AUD quoted, INR charged | **Fixed.** `planCharge()` in `lib/locale/countries.ts` is the single source for both the page and the server. Indian amounts pinned unchanged in `tests/planCharge.test.ts`. |
| A2 | Razorpay international / e-mandate | **Resolved.** International payments confirmed enabled. Non-INR monthly is now a one-time 30-day order, not a subscription — Razorpay Plan objects are INR-denominated and the mandate rails are Indian. The billing page says so. |
| A3 | Indian IGST on an export | **Changed, needs your partner's sign-off.** `gstRate` is 0 outside India, so no IGST is charged or printed abroad. Whether the zero-rating is correctly filed (LUT, or pay-and-refund) is a filing decision, not a code one. If a declaration must appear on the invoice, the place for it is `exportNote` in `lib/email/templates/paymentInvoice.ts`. |
| B1 | Currency flips to ₹ on first settings save | **Fixed.** Onboarding writes `org_settings.locale` at org creation. |
| B2 | Onboarding discards the country | **Fixed.** `countryCodeFromName()` resolves it to an ISO code. |
| B3 | "Sets your workspace timezone" is untrue | **Copy fixed.** The claim is gone; the underlying IST anchoring is not. |
| B4 | `fiscalYearStart` is dead | **Fixed.** `financialYearOf`, `financialYearOptions` and `rebaseDatesToFy` take a country and pivot on its first month; a January start is labelled as the calendar year it is. Omitting the country is India, asserted identical in `tests/caFinancialYear.test.ts`. The compliance module still asks for India's, which is correct — its catalogue *is* India's. |
| B5 | ICAI catalogue not gated by country | **Fixed.** Gated at org creation and in `useOrgSettings`. |
| B6 | Every cron is IST-anchored | **Fixed for all eleven customer-facing jobs** — recurring spawn, CA compliance spawn, client-document reminders, due-soon/overdue/escalation, both digests, trial expiry, onboarding nudges, upgrade pushes, re-engagement and the weekly engagement email. Each has one cron trigger per timezone group and processes only the orgs whose local time it is; see `lib/inngest/orgClock.ts`. India's firing instant is unchanged in every case. **Still on one clock, deliberately:** the nightly backup and weekly retention sweep (one database, one run — six would do the same work six times), the weekly usage report (it goes to us, not customers), and the MSME reminder pass (India-only product, India-only deadlines). Each now says so at its cron line. |
| C1 | `fmtDate` hardcodes `en-US` | **Open.** Affects existing Indian users equally; changing it churns every date in the app. |
| C4 | Phone validation too tight | **Fixed.** 7–20 characters. |
| C5 | WhatsApp consent inferred | **Fixed** outside India; India unchanged. |
| E | Data residency / APP 8 | **Open — not a code item.** |

Three things that were not in the original audit and were fixed alongside it,
because they are the same class of bug:

* **"Due in N hours" was measured against midnight in Mumbai.** The due-soon
  reminder parsed the deadline as `${dueDate}T23:59:59+05:30` for everyone.
  It now ends the day where the org is.

And two on the money path:

* **`billing_cycle` was taken from the request body**, exactly as `plan_tier`
  once was. Pay for one month, post back `annual`, get 365 days of access.
  Orders now stamp the cycle in their Razorpay notes and
  `/api/settings/billing/verify` reads it back.
* **The invoice amount came from the browser.** A customer's copy of a
  financial record was whatever their page claimed. `readPaidAmount()` now
  takes it from the Razorpay order.

One job found broken while converting the others, and since deleted:
**`monthlyDocReminders` had never sent a reminder.** It inserted `type`,
`payload` and `scheduled_for` into `notification_queue`, which has none of
those columns and requires `user_id` and `user_email`, so every insert was
rejected — and the rejection was swallowed by `.then(undefined, () => {})`. It
ran monthly, walked every CA org's tasks and reported a count it had not sent.

It was also redundant. `clientDocReminders` already chases clients for missing
CA-compliance documents **daily**, on a graduated schedule (7 days before the
collection deadline, then 2, then the day itself, then the day after), per
document type from the master task's `attachment_headers`, emailing both the
client and the CA assignee and batching each recipient down to one message. The
monthly job was an ungraduated subset of that, so it was removed rather than
repaired — there was no behaviour to preserve, because it had none.

Still INR-only by design: the ₹499 Professional Setup & Onboarding fee. It is
a separate concierge product with no overseas price, and an international card
can pay an INR order now that international payments are on.

---

## A. Joining your existing org — clean

Verified end to end, nothing blocking.

- **Sign-in** (`app/login/page.tsx`) offers Google OAuth, Microsoft OAuth, magic
  link, and email + password. There is no SMS/phone OTP and no India-only
  factor. `middleware.ts` has no geo gate.
- **Invite** `POST /api/team` → `inviteUserToOrg()` (`lib/auth/inviteUser.ts`)
  mints the link with `generateLink()` and delivers it over Brevo, not Supabase
  SMTP — so it is not subject to the Supabase hourly email cap. Delivery to a
  `.com.au` address is ordinary transactional mail.
- **Join** `POST /api/onboarding/join-invite` asks an invitee for a name only
  (phone optional) and **never shows the country step** —
  `app/onboarding/page.tsx:127-133` branches on `inviteData` and skips straight
  to the join call. So none of the India-specific onboarding fields apply.
- **Seats**: a trialing or Pro org allows 50 members
  (`lib/utils/planGate.ts:10`). Adding one person is nowhere near the limit.
- **Roles and permissions** have no country coupling.
- **Dates** are stored as `YYYY-MM-DD` / ISO, and `isOverdue()`
  (`lib/utils/format.ts:35-38`) compares against the *browser's own* local day,
  so "overdue" renders correctly for a user in Sydney.

Two things still bite in scenario A:

- **Digest and reminder timing (B6 below).** Every cron is IST-anchored, so the
  "Morning digest" lands at ~13:45 Sydney and the "Evening digest" at ~23:30.
- **WhatsApp opt-in (C5 below).** `join-invite/route.ts:41` sets
  `whatsapp_opted_in: !!phone` — merely supplying a phone number opts them in.

---

## B. Blockers — a paying Australian customer

### A1 — Prices are shown in AUD, the charge is in INR

The billing page renders per-country pricing from the profile:

- `app/(app)/settings/billing/BillingView.tsx:420-487` reads
  `countryProfile.pricing[plan]` and `countryProfile.currencySymbol`.
- `lib/locale/countries.ts:64-70` gives AU: Starter **A$45**/mo, Pro **A$115**/mo,
  Business **A$219**/mo (annual effective A$36 / A$92 / A$175).
- The upgrade button literally reads `Upgrade to Pro — A$115`
  (`BillingView.tsx:520`).

The server ignores country entirely:

- `app/api/settings/billing/route.ts:16-27` — `PLAN_PAISE` and
  `PLAN_PAISE_ANNUAL` are fixed INR constants. `getCountry` is never imported.
- The Razorpay order/subscription is created with `currency: 'INR'`
  (`route.ts:129`, `route.ts:169`), and the checkout is forced to
  `currency: 'INR'` client-side (`BillingView.tsx:163`).
- 18% is added on top (`route.ts:162`: `basePaise * 1.18`).

**Net effect:** a Sydney firm shown **A$115/mo** is charged **₹2,948.82**
(₹2,499 + 18%). Annual: shown A$92/mo (≈A$1,104/yr), charged **₹23,988**. At any
plausible AUD/INR rate that is roughly half the quoted price — a revenue leak,
and a quoted-vs-charged mismatch that a card issuer or the customer can dispute.

This also reaches the public web: `app/page.tsx:26` resolves the country from
the Vercel IP header and publishes the AUD figures into the JSON-LD
`softwareApplicationSchema`, so Google indexes a price you cannot charge.

### A2 — The monthly path is an Indian e-mandate subscription

- **Monthly** → Razorpay **subscription** / autopay
  (`BillingView.tsx` "Monthly subscription checkout (autopay)", `subscription_id`).
- **Annual** → one-time order (`app/api/settings/billing/route.ts:159-186`).

Razorpay subscriptions run on Indian e-mandate rails (cards issued in India,
UPI, netbanking). An Australian-issued card is very likely to be ineligible or
declined. Even the one-time annual order needs **International Payments**
explicitly activated on the Razorpay account, and settlement is still INR.

**This is the most likely hard failure.** It is also the cheapest to check: open
the Razorpay dashboard → Account & Settings → Payment Methods and confirm
whether international cards are enabled, before their trial ends.

### A3 — The invoice charges and states Indian IGST @ 18% to a foreign buyer

`lib/email/templates/paymentInvoice.ts:31-37,137` reverse-calculates the base
from the GST-inclusive total and prints `IGST @ 18%` in ₹, with
`SELLER_GSTIN` on it.

Supply of a service to a recipient outside India is an **export of service** and
is zero-rated under the IGST Act (LUT route, or pay-and-refund). Putting an 18%
IGST line on an Australian customer's invoice is both the wrong amount collected
and the wrong document issued — and the customer cannot claim it anywhere.

**This is a tax and policy call, not a code call.** Your partner is the CA; this
one is theirs to rule on. Flagging it, not deciding it.

---

## C. High — silently wrong behaviour

### B1 — The workspace currency flips to ₹ the first time anyone saves an unrelated setting

`app/api/onboarding/route.ts` **never creates an `org_settings` row** — grep for
`org_settings` in that file returns nothing. Consequences, in order:

1. While no row exists, `GET /api/settings/bootstrap` reads
   `storedCountry = undefined` and falls back to `detectCountryFromIp(request)`
   (`bootstrap/route.ts:60-62`) → a Sydney IP resolves **AU**, so the firm sees
   A$ pricing.
2. The first save from any of `/api/settings/categories`, `/custom-fields`,
   `/tasks`, or `/permissions` upserts a row **without naming `locale`**, so the
   column default `'{"country": "IN"}'`
   (`supabase/migrations/add_org_settings_locale.sql:5`) lands.
3. From that moment the whole UI silently switches to ₹ and Indian pricing, with
   no action by the user and no notice.

So the currency an Australian firm sees depends on which settings page they
happened to open first. **Fix: write `locale` at org creation.**

> Also unverified: whether `add_org_settings_locale.sql` has actually been run in
> production. There is no migration runner. If the column is missing, the
> `bootstrap` select errors as a whole and `custom_fields`, `task_fields` and
> `role_permissions` all come back null app-wide — which would be loudly
> visible, so it has probably been applied. Worth confirming.

### B2 — Onboarding collects the country and throws it away

The wizard offers "Australia" (`app/onboarding/page.tsx:9`), and the submit
sends `country: form.country` (`page.tsx:260`). The server files it under
`organisations.marketing_data.country` as the display string `"Australia"`
(`app/api/onboarding/route.ts:157`) and passes it to the super-admin alert
(`route.ts:366`). It is **never** converted to an ISO code or written to
`org_settings.locale`. Nothing the user chose reaches the localisation layer —
only the IP sniff does.

### B3 — "Sets your workspace … timezone" is not true

`app/(app)/settings/organisation/OrgForm.tsx:88` promises the country selector
sets "currency, timezone and plan pricing". Pricing is display-only (A1), and
timezone is honoured only where a caller passes the country into
`todayInCountry()`. These all pass `null`, so they resolve to `Asia/Kolkata`:

- `app/(app)/compliance/CAMasterView.tsx:63,1863,1919`
- `app/(app)/compliance/ComplianceShell.tsx:771`
- `app/(app)/compliance/CAClientSetupView.tsx:351`
- `app/api/ca/master/route.ts:23,82,156`
- `app/api/ca/import-csv/route.ts:76`
- `lib/msme/today.ts:32`

And `lib/inngest/functions/recurringSpawn.ts:21` hardcodes `+5.5h` outright.
Sydney is 5½ hours ahead of India, so for ~5½ hours every day the app's "today"
is the Australian user's yesterday.

The paths that *do* resolve per-org correctly: `api/ca/trigger/route.ts:60`,
`api/ca/missed/route.ts:48`, `caComplianceSpawn.ts:54`, `notices/page.tsx:26`,
`leads/page.tsx:34`, `lib/attendance/orgDay.ts:23`.

### B4 — `fiscalYearStart` is declared and never read

`lib/locale/countries.ts:26` defines it, and sets AU = `7` (July — correct for
Australia). Nothing reads it. `lib/ca/financialYear.ts:32` hardcodes
`month >= 4 ? year : year - 1`, so every FY label an Australian sees is India's
Apr–Mar. Only matters if they touch the compliance module — see B5.

### B5 — The ICAI compliance catalogue is not gated by country

`complianceCatalogue` is read in exactly one place, and it is copy text:
`OrgForm.tsx:89`. Meanwhile `ca_compliance` is in the `pro` feature list
(`lib/utils/planGate.ts:10`), and a new org starts on a Pro trial
(`app/api/onboarding/route.ts:146-147`).

So an Australian CPA on day one gets the full 69-task Indian statutory
catalogue — GSTR-3B, TDS 26Q, ITR, Form 15CA. Nothing breaks; it is just a bad
first impression. Hide the module when `complianceCatalogue === 'none'`.

### B6 — Every cron is anchored to IST

Converted to Sydney (AEDT, UTC+11, December):

| Job | Schedule | Sydney local |
|---|---|---|
| `recurringSpawn.ts:16` | `30 1 * * *` UTC | **12:30** |
| `dailyReminders.ts:20` | `30 2 * * *` UTC | **13:30** |
| `digestNotifications.ts:230` "Morning digest" | `TZ=Asia/Kolkata 15 8` | **13:45** |
| `digestNotifications.ts:237` "Evening digest" | `TZ=Asia/Kolkata 0 18` | **23:30** |
| `caComplianceSpawn.ts:34` | `50 1 * * *` UTC | 12:50 |
| `clientDocReminders.ts:38` | `10 2 * * *` UTC | 13:10 |
| `trialExpiry.ts:59` | `TZ=Asia/Kolkata 0 9` | 14:30 |
| `onboardingNudge.ts:14` | `TZ=Asia/Kolkata 30 9` | 15:00 |
| `upgradePush.ts:23`, `reEngagement.ts:16` | IST 11:00 / 11:30 | 16:30 / 17:00 |

And the UI says so in writing: `app/(app)/recurring/RecurringView.tsx:710,1270`
("7:00 AM IST") and
`app/(app)/settings/notification-frequency/NotifFrequencyView.tsx:42,126-127`
("8:00 AM IST", "6:00 PM IST"). An Australian firm gets its morning briefing
after lunch and its evening one near midnight, and the product tells them that
is intentional.

---

## D. Medium / cosmetic

- **C1 — `fmtDate` hardcodes `en-US`.** `lib/utils/format.ts:6,11` renders
  "Dec 21, 2026". Both India and Australia write "21 Dec 2026". Pre-existing and
  equally wrong for current users — not an Australia regression.
- **C2 — `fmtCurrency` defaults to `INR`/`en-IN`** (`format.ts:23`). Call sites
  would have to pass the org profile for any of this to matter.
- **C3 — India-only UI furniture they will meet.** GSTIN autofill panel on new
  client (`NewClientForm.tsx:281-332`); PAN and GSTIN fields on client edit
  (`ClientEditForm.tsx:158-159`); "Collect KYC documents (PAN, Aadhaar,
  photograph)" and "Verify GSTIN" in the onboarding checklist
  (`ClientOnboardingChecklist.tsx:6-7`); the DSC expiry tracker; `+91`
  placeholders in five forms; the Indian support number in the header
  (`components/layout/Header.tsx:614`). None of it blocks anything — GSTIN is
  optional (`NewClientForm.tsx:200` only uses it at exactly 15 characters), and
  so is the GSTIN on the billing modal (`BillingView.tsx:122` requires only
  `legal_name`).
- **C4 — Phone validation is tight but passable.**
  `app/onboarding/page.tsx:131` allows 7–15 characters.
  `+61 412 345 678` is exactly 15 and passes; `+61 (0)2 1234 5678` fails.
  Applies to org creators only, not invitees.
- **C5 — WhatsApp.** `lib/whatsapp/client.ts` sends via MSG91 with templates
  registered for Indian traffic, and `join-invite/route.ts:41` sets
  `whatsapp_opted_in: !!phone` — supplying a number is treated as consent. For
  an Australian recipient that is an unsolicited-commercial-message risk under
  the Spam Act 2003, and the MSG91 template will likely fail to deliver anyway.

---

## E. Not code — worth deciding before they sign

- **Data residency / Australian Privacy Act, APP 8.** If the Supabase project
  and the R2 bucket sit in an Indian or US region, an Australian CPA storing
  client data in upFloat is making a cross-border disclosure and remains
  accountable for it. CA ANZ / CPA Australia members get asked this during
  practice reviews. At minimum the privacy policy should name the hosting
  regions.
- **Terms and governing law** almost certainly name Indian jurisdiction only.

---

## Recommendation

**If they are joining your org as a team member:** ship it. Fix C5 (stop
inferring WhatsApp consent from a phone number) and tell them about the digest
timing. Everything else in this document is irrelevant to them.

**If they are signing up as their own Australian firm:** do not let them reach
the billing page as-is. Minimum set, in order:

1. **A2** — confirm in the Razorpay dashboard whether international payments are
   enabled at all. If they are not, nothing else on this list matters.
2. **A1** — make the server the single source of price. Either charge in the
   org's currency, or (far simpler) remove non-INR pricing from the UI and quote
   international customers in INR.
3. **A3** — decide the GST treatment with your partner before issuing a single
   invoice to Australia.
4. **B1 + B2** — write `locale.country` at org creation from the selected
   country, so the currency cannot flip on its own.
5. **B5** — hide the ICAI catalogue when `complianceCatalogue === 'none'`.
6. **B6** — either schedule the digests off the org's timezone, or stop printing
   "IST" in the UI for non-IN orgs.

**B3, B4, C1–C4** are correctness debt, not launch blockers.
