# Payments, referral and partner-program audit — 17 Dec 2026

Static audit of every money path: plan billing, MSME pack purchase, coupons,
referral extensions, partner commission and payouts. Read end to end, not
sampled.

**Nothing here has been changed.** This is the audit only.

## 0. Verdict

The MSME pack purchase path is genuinely well built — it is the reference
implementation in this repo for how to verify a payment, and it already does
everything the plan-billing path is missing. The partner withdrawal path is
also sound.

The problems are concentrated in two places: **the plan-billing flow
(`/api/settings/billing/*`) trusts the browser for what was bought**, and **the
subscription webhook can write `plan_tier: 'free'` onto a paying customer**.
Both are reachable in production today.

Separately, there is a **complete second partner system that is dead** — tables
with no writer, 831 lines of UI, and commission rates that contradict the live
program. Users never see it (the page redirects), but anyone handed this
codebase will lose hours in it.

| # | Finding | Severity | Reachable now |
|---|---|---|---|
| A | Paid plan tier is taken from the client on verify | **High** | Yes |
| B | Webhook writes `plan_tier: 'free'` on unhandled events | **High** | Yes, if those events are enabled |
| C | Commissions marked `paid` when a payout is merely *requested* | Medium | No (latent) |
| D | Dead parallel partner system with contradictory rates | Medium | Handover risk |
| E | Referral apply: both writes unchecked, returns success regardless | Medium | Yes |
| F | Commission paid on GST-inclusive amounts (+18%) | Medium | Yes — policy call |
| G | No idempotency on the subscription webhook | Low-Med | Yes |
| H | MSME verify trusts client `financial_year`, races the webhook | Low-Med | Yes |
| I | Coupon `uses_count` lacks the optimistic lock in 2 of 4 paths | Low-Med | Yes |
| J | Setup-fee verify not bound to the setup-fee order | Low | Yes |
| K | Plain `!==` on HMAC in both billing verify routes | Low | Yes |
| L | No CHECK constraint on `organisations.plan_tier` | Low | Yes |
| M | No RLS on the tables holding payment + bank details | **Verify in prod** | Unknown |

---

## A. The paid plan tier is whatever the browser says it is

`app/api/settings/billing/verify/route.ts`

```ts
const { razorpay_order_id, razorpay_payment_id, razorpay_signature,
        plan_tier, billing_cycle, amount_paise } = await req.json()
...
const orgUpdate: Record<string, any> = { plan_tier, status: 'active' }
```

The HMAC check is correct, and there *is* an idempotency check on
`billing_events.payment_id`. But the signature is
`HMAC(order_id|payment_id)` — it proves **a payment happened**, not **what it
was for**. `plan_tier` never gets compared to the order. `amount_paise` is used
only to render the invoice email.

**Concrete exploit** (an org owner or admin, against their own org):

1. `POST /api/settings/billing` with `plan_tier: 'starter'`, `billing_cycle: 'annual'` → order for ₹9,588 + GST
2. Pay it normally. Razorpay returns a real `order_id`, `payment_id`, `signature`.
3. `POST /api/settings/billing/verify` with those three real values, but `plan_tier: 'business'`
4. Signature validates. Idempotency passes. Org is written to `plan_tier: 'business'`, `status: 'active'`, `trial_ends_at: +365 days`.

Paid ₹9,588, received the ₹47,988/yr tier.

**The fix is already half-written.** All three order-creation branches in
`app/api/settings/billing/route.ts` already stamp the intended tier onto the
Razorpay object:

```ts
notes: { org_id, plan_tier, ... }
```

So the authoritative tier is recorded server-side at Razorpay and can be read
back. Either:

- fetch `GET https://api.razorpay.com/v1/orders/{order_id}` in the verify route and require `order.notes.plan_tier === plan_tier` and `order.amount === expected`, or
- do what the MSME path does (below) — write a pending row keyed by `order_id` holding the tier and amount, and compare against that on verify.

The second is cheaper and matches the pattern already in the repo.

> This is the same class of bug the MSME path calls out by name and guards
> against — see §"What is genuinely good".

---

## B. The subscription webhook downgrades paying customers

`app/api/webhooks/razorpay/route.ts`

```ts
let planTier = 'free'      // ← initialised to free
let status   = 'active'
switch (event.event) {
  case 'subscription.activated':
  case 'subscription.charged':   { /* maps plan_id → tier */ status = 'active'; break }
  case 'subscription.cancelled':
  case 'subscription.expired':   planTier = 'free'; status = 'cancelled'; break
  case 'subscription.pending':   status = 'past_due'; break   // ← planTier never set
}
// no default case
await admin.from('organisations')
  .update({ plan_tier: planTier, status, subscription_id: subId })
```

Two bugs from one line:

1. **`subscription.pending`** — a card that momentarily fails. The intent is
   clearly "mark past_due, keep the plan". `planTier` is never assigned, so it
   keeps its initial `'free'` and the customer is **stripped of their paid
   tier** over a temporary payment failure.

2. **No `default` case.** Any subscription event not in the switch —
   `subscription.updated`, `.paused`, `.resumed`, `.halted`,
   `.authenticated` — falls straight through and writes
   **`plan_tier: 'free'`, `status: 'active'`**. A paused subscription silently
   becomes a free active org.

Non-subscription events (`payment.captured`, `order.*`) are safe, but only
**by accident**: `payload.subscription` is undefined → `custId` undefined →
the org lookup matches nothing → the whole block is skipped. That is luck, not
a guard.

**Needs a production check:** which events are ticked in Razorpay Dashboard →
Account & Settings → Webhooks. If `subscription.pending`, `.updated`,
`.paused` or `.halted` are enabled, this is firing today.

**Fix:** initialise `planTier` to the org's *current* tier rather than
`'free'`, only ever downgrade in the explicitly-cancelled branches, and add a
`default` that logs and returns without writing.

---

## C. Commissions are marked paid before any money moves

`app/api/partner/payout/route.ts`

```ts
const { data: payout } = await admin.from('partner_payouts')
  .insert({ ..., status: 'requested' })     // ← no money sent yet

await admin.from('partner_commissions')
  .update({ payout_id: payout.id, status: 'paid' })   // ← but marked paid
  .in('id', (approved ?? []).map(c => c.id))
```

The payout is `requested`. The commissions are immediately `paid`. So:

- the partner is shown "paid" for money they have not received, and
- **if the payout is ever rejected or fails, those commissions are gone** —
  the next payout query filters `.eq('status','approved').is('payout_id', null)`,
  which excludes them permanently. Silent forfeiture.

There is also **no error check on that update**. If it fails, the payout row
exists and the commissions stay `approved` with no `payout_id`, so they can be
paid a second time.

I confirmed **no code anywhere transitions `partner_payouts` past
`requested`** — there is no processing route, so this is handled by hand in the
Supabase dashboard, with nothing to reverse the commission rows.

**Currently latent**, because `partner_commissions` has no writer at all
(§D) — the approved total is always ₹0, so the route always fails the ₹500
minimum. It becomes live the moment anything populates that table.

---

## D. There are two partner systems and one of them is dead

| | In-app (`/api/partner/*`) | Standalone portal (`/api/partner-portal/*`) |
|---|---|---|
| Tables | `partner_commissions`, `partner_payouts` | `standalone_partners`, `partner_portal_invites`, `standalone_partner_withdrawals` |
| Earnings | read from `partner_commissions` | computed live by `computeMsmeEarnings` |
| Bronze | **10%** | **5%** |
| Silver | **15%** | **10%** |
| Gold | 20% | 20% |
| Tier driver | active referrals | signed-up referrals |
| Status | **dead** | **live** |

`partner_commissions` has **zero writers** — verified across all TS/TSX, all 84
migrations (no trigger, no function) and the n8n flows. It is only ever read,
plus the one update in §C.

So `/api/partner` always computes `totalEarned = 0`, `pendingPaise = 0`,
`thisMonth = 0`, while confidently rendering a tier ladder and a commission
rate.

**Users are not affected** — `app/(app)/partner/page.tsx` is a bare
`redirect('/partners/dashboard')`, and the sidebar only ever links to
`/partners/dashboard`. `PartnerView.tsx` (831 lines) is unreachable.

But `/api/partner` and `/api/partner/payout` are **still live HTTP endpoints**,
and the dead UI quotes rates that are double the real ones. For a handover this
is the single most expensive thing in this report: someone debugging "why does
a partner see ₹0" will land in the dead system, and its copy will tell them the
rate is 10% when the code that pays says 5%.

**Recommendation:** delete `PartnerView.tsx`, `app/api/partner/route.ts`,
`app/api/partner/payout/route.ts`, and drop the two tables — or, if they are
kept for a planned feature, say so in a header comment on each.

---

## E. Referral apply reports success whether or not it worked

`app/api/referral/apply/route.ts`

The fraud guards here are genuinely strong — seven of them, including phone
overlap, circular rings and a network-ring check. The ending lets them down:

```ts
await Promise.all([
  admin.from('organisations').update({ trial_ends_at, trial_extension_days }).eq('id', referrerOrg.id),
  admin.from('referral_redemptions').insert({ ... }),
])
return NextResponse.json({ success: true, extension_days: extensionDays })
```

Neither result is checked. Consequences:

- If the `update` fails, the API still returns `{ success: true, extension_days: 7 }`. The user is told their code applied when nothing happened.
- The two writes are independent, not atomic. If the `insert` fails — including when the `redeemer_org_id` unique index rejects a concurrent duplicate — **the trial extension is still granted**, with no redemption row recorded. `organisations.trial_extension_days` then exceeds `SUM(referral_redemptions.extension_days)`, and the audit trail no longer explains the granted days.
- Guard 2 (already-redeemed) is a check-then-act with the real guard in the DB index, so two concurrent applies from one org can both pass the check; only the insert is blocked, and the extension lands twice.

**Fix:** check both errors; do the insert *first* and only extend if it
succeeded, treating `23505` as "already redeemed" — the same shape
`partner-portal/withdraw` already uses correctly.

**Verification SQL:**

```sql
select o.id, o.name, o.trial_extension_days,
       coalesce(sum(r.extension_days), 0) as recorded
from organisations o
left join referral_redemptions r on r.referrer_org_id = o.id
group by o.id, o.name, o.trial_extension_days
having o.trial_extension_days <> coalesce(sum(r.extension_days), 0);
```

Any row returned is a drift caused by this.

---

## F. Partner commission is paid on GST, not just on revenue

`msme_pack_payments.amount_paise` stores the **GST-inclusive** charge —
`Math.round(basePaise * 1.18 * (1 - discountPct/100))`. `computeMsmeEarnings`
takes the partner's percentage of that figure.

GST is collected on the government's behalf and remitted; it is not revenue.
Paying a percentage of it overpays commission by 18%.

Business pack, Gold partner at 20%:

| | |
|---|---|
| Base ₹29,999 → charged | ₹35,398.82 |
| Commission paid now (20% of charged) | **₹7,079.76** |
| Commission on ex-GST base | ₹5,999.80 |
| Overpayment per referral | **₹1,079.96** |

The code comments frame GST-inclusive as deliberate ("storing [ex-GST] would
understate the payment **and any partner commission derived from it** by 18%"),
so this may be a conscious choice — it is flagged because it costs real money
on every referral and is worth confirming rather than inheriting. **This is a
policy decision for you and your partner, not a bug I would fix unilaterally.**

---

## G–L. Smaller, confirmed

**G — No idempotency on the subscription webhook.**
`app/api/webhooks/razorpay/route.ts` inserts into `billing_events` without
checking `event.id` or `payment_id` first, while
`settings/billing/verify` does. Razorpay retries webhooks, so duplicates are
expected. `billing_events` has exactly one reader (that idempotency check), so
nothing displays a wrong revenue figure today — but it is the payment audit
log, and it is lossy.

**H — MSME verify trusts the client's `financial_year`.**
The PUT takes `financial_year` from the browser and never compares it to the
order. The file argues this is safe because every year costs the same, which
holds on price — but the webhook reads the year from the tamper-proof order
`notes` while the PUT reads it from the browser, and `grantYearPack` is a
read-modify-write on one JSONB column. If the two run concurrently for the same
payment (Razorpay fires while the browser is posting) and the years differ, one
write clobbers the other: the firm can end up entitled for a year it did not
buy, while the year it *did* buy shows unpaid. `msme_pack_payments` has **no
`financial_year` column**, so verify currently cannot cross-check it even if it
wanted to. The idempotency check is also read-before-write, so two concurrent
PUTs with different years can both pass it.

**I — Coupon `uses_count` loses increments in the MSME paths.**
`app/api/coupon/route.ts` and `settings/billing/verify` both guard the
read-modify-write with an optimistic lock (`.eq('uses_count', coupon.uses_count)`).
`app/api/msme/pay/route.ts:236` and `app/api/msme/pay/webhook/route.ts:176`
do not. Concurrent redemptions lose counts, so a `max_uses`-limited coupon can
be redeemed past its cap.

**J — Setup-fee verify is not bound to the setup-fee order.**
`settings/billing/setup-fee/verify/route.ts` checks the signature and flips
`setup_fee_paid: true`, without confirming the order's amount is ₹499 or that
its `notes.type === 'setup_fee'`. Any valid payment signature from this
Razorpay account satisfies it. Low impact (₹499, and you must genuinely pay
something), but the same root cause as §A.

**K — Plain string compare on the HMAC.**
`settings/billing/verify` and `setup-fee/verify` both use `expected !== razorpay_signature`.
The subscription webhook and the whole MSME path correctly use length-checked
`crypto.timingSafeEqual` on hex buffers. Remote timing attacks on an HMAC are
impractical, so this is low severity — but it is an inconsistency that makes
the secure routes look optional.

**L — `organisations.plan_tier` has no CHECK constraint.**
Only `coupons.plan_tier` is constrained (`'starter','pro','business'`). The
`organisations` column accepts any string, and §A's verify route writes it with
no allowlist check — whereas order *creation* validates it against `PLAN_IDS`.
So an arbitrary value can be persisted, and the plan gates that read
`org.plan_tier` would then compare against something nobody anticipated.

---

## M. Verify in production: RLS on the money tables

No migration contains `ENABLE ROW LEVEL SECURITY` for any of:

`msme_pack_payments`, `billing_events`, `partner_payouts`,
`standalone_partner_withdrawals`, `standalone_partners`,
`partner_portal_invites`

`standalone_partner_withdrawals` holds `bank_account`, `bank_ifsc` and
`upi_id` in plaintext; `partner_payouts.bank_details` holds the account number
in JSONB. Every code path reaches them through `createAdminClient()`
(service role), so the app works either way — which is exactly why an absent
policy would go unnoticed.

Whether this is exposed depends on the `anon` / `authenticated` grants, which
are not in the repo. Run this in the Supabase SQL editor:

```sql
select c.relname as table_name,
       c.relrowsecurity as rls_enabled,
       has_table_privilege('anon', c.oid, 'SELECT')          as anon_can_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') as auth_can_select
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('msme_pack_payments','billing_events','partner_payouts',
                    'standalone_partner_withdrawals','standalone_partners',
                    'partner_portal_invites','coupons','coupon_redemptions')
order by c.relname;
```

Any row with `rls_enabled = false` **and** a `true` in either grant column is
directly readable over PostgREST by anyone with the anon key — which ships in
the client bundle.

---

## N–P. Accuracy of displayed figures

**N — Unpaged `.in()` truncates silently at 1000 rows.**
`lib/partner/commission.ts` chains `.in('email', …)`, `.in('user_id', …)`,
`.in('org_id', …)` with no paging, and referral guard 6 does the same over
prior redeemers. PostgREST caps at 1000 rows without erroring, and long URLs
414 (which reads as "no rows"). A partner past ~1000 referrals would see
**understated** earnings; the referral guard would silently stop detecting that
ring. The repo already has `fetchAllRows` and `chunk()` in
`lib/supabase/fetchAll.ts` for exactly this.

**O — Which org counts is non-deterministic.**
`commission.ts` takes "the first of the user's orgs that has a paid pack", but
`userToOrgIds` is built from an unordered `org_members` query. If a referred
user belongs to two orgs that both bought packs, **which pack is credited can
change between page loads**, so the displayed balance can move on refresh with
nothing having happened. Add an `.order()` and a documented tie-break.

**P — Partner overpayment is hidden rather than surfaced.**
`availablePaise: Math.max(0, earnedPaise - deducted)`. If `earnedPaise` ever
drops below what has already been withdrawn — a pack payment row deleted, an
org removed, a referral's `signed_up` flipped back — the shortfall is clamped
to ₹0 and nothing anywhere reports that the partner was overpaid.

---

## What is genuinely good

Worth stating plainly, because it is the pattern the weak routes should copy.

**`app/api/msme/pay/route.ts` PUT is the reference implementation.** It does
all six things correctly:

- `timingSafeEqual` on length-checked hex buffers
- looks the order up by `gateway_order_id` in `msme_pack_payments`
- **rejects cross-org replay** — `packPayment.org_id !== mb.org_id` → 403
- **rejects tier-swap** — `packPayment.pack_tier !== pack_tier` → 400 (this is §A, already solved, in the same codebase)
- idempotency on `gateway_payment_id`
- takes the amount from the stored pending row, never from the client

**`app/api/msme/pay/webhook/route.ts`** reads `pack_tier`, `org_id` and
`financial_year` from the order `notes` — the one copy the browser cannot
touch — and marks the payment paid *before* granting slots so a retry cannot
double-grant.

**`app/api/partner-portal/withdraw/route.ts`** computes the displayed balance
and the withdrawable balance with the *same* function, so they cannot diverge;
deducts pending as well as paid withdrawals; validates IFSC; and leans on a
partial unique index rather than a check-then-insert.

**`lib/partner/attribution.ts`** credits exactly one partner per signup, with a
documented preference order, and never throws — so attribution cannot break a
signup.

**`lib/msme/packGrant.ts`** is one function for all three callers, with the
bug it closed written into the header (packs used to overwrite each other
across financial years).

**`app/api/referral/apply/route.ts`** has seven real anti-fraud guards,
including phone-overlap and network-ring detection, and returns one generic
error so codes cannot be enumerated.

The comments throughout these files explain *why*, and several carry a full
post-mortem of the bug that caused them. That is unusually good, and it is what
makes the codebase auditable at all.

---

## Recommended order

1. **§A** — bind the paid tier to the order. Highest value, lowest risk, and the pattern already exists in `msme/pay`.
2. **§B** — check the Razorpay dashboard's enabled events, then fix the `'free'` default and add a `default` case.
3. **§M** — run the RLS query. Five minutes; tells you whether partner bank details are exposed.
4. **§E** — check both writes in referral apply; run the drift query.
5. **§D** — delete the dead partner system before anyone inherits it.
6. **§F** — decide the GST question with your partner.
7. **§G, I, L, K** — small, independent hardening.
8. **§H, N, O, P** — correctness of displayed figures.

## What this audit did not cover

- Invoice generation and GST numbering (`app/api/invoices/*`) — not read.
- `app/api/admin/coupons/*` and `app/api/msme/coupon` — only their `uses_count` writes were checked.
- Anything requiring production data or the Razorpay dashboard: which webhook events are enabled, actual RLS grants, whether any `plan_tier` drift already exists.
- No runtime testing. There are no `.env` files locally, so the app cannot run here; everything above is read from source.
