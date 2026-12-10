export interface MsmePack {
  tier:                 string
  label:                string
  vendor_limit:         number
  price_paise:          number   // annual BASE price EXCLUDING GST. Checkout adds 18%.
                                 // Must stay ex-GST: the pay route multiplies by 1.18.
  price_label:          string   // annual display price (excl. GST) shown to user
  per_vendor:           string
  recommended?:         boolean
}

export const FREE_VENDOR_LIMIT = 5

// Annual display prices match the new pricing sheet.
// Razorpay is charged: display price + 18% GST (calculated at checkout).
export const MSME_PACKS: MsmePack[] = [
  { tier: 'free',         label: 'Free',         vendor_limit: 5,   price_paise: 0,        price_label: '₹0',       per_vendor: 'Free' },
  { tier: 'pack_25',      label: 'Starter',      vendor_limit: 25,  price_paise: 299900,   price_label: '₹2,999',   per_vendor: '₹120/vendor' },
  { tier: 'pack_100',     label: 'Growth',       vendor_limit: 100, price_paise: 799900,   price_label: '₹7,999',   per_vendor: '₹80/vendor' },
  { tier: 'pack_250',     label: 'Professional', vendor_limit: 250, price_paise: 1699900,  price_label: '₹16,999',  per_vendor: '₹68/vendor', recommended: true },
  { tier: 'pack_500',     label: 'Business',     vendor_limit: 500, price_paise: 2999900,  price_label: '₹29,999',  per_vendor: '₹60/vendor' },
  { tier: 'pack_enterprise', label: 'Enterprise', vendor_limit: 9999, price_paise: 0,      price_label: 'Custom',   per_vendor: '—' },
]

export function getPackByTier(tier: string): MsmePack {
  return MSME_PACKS.find(p => p.tier === tier) ?? MSME_PACKS[0]
}

// Addon packs map to the same pricing tiers — user adds slots from plans below their current tier
export interface MsmeAddonPack {
  slots:           number
  price_paise:     number
  price_label:     string
  label:           string
}

export const MSME_ADDON_PACKS: MsmeAddonPack[] = [
  { slots: 25,  price_paise: 299900,  price_label: '₹2,999',  label: '+25 vendors' },
  { slots: 100, price_paise: 799900,  price_label: '₹7,999',  label: '+100 vendors' },
  { slots: 250, price_paise: 1699900, price_label: '₹16,999', label: '+250 vendors' },
]

/* ─────────────────────────────────────────────────────────────────────────
   Financial-year packs
   ─────────────────────────────────────────────────────────────────────────
   A pack is bought FOR a financial year and covers 1 April to 31 March of
   that year. Usage is counted inside the same window, so every financial
   year carries its own fresh count and 1 April resets it with nothing having
   to go and reset anything.

   This is the third shape this has had, and the first two are why:

     1. A single payment bought the vendor limit FOR EVER. Priced annually,
        never expired.
     2. The TERM became annual — a rolling twelve months from paid_at — but
        usage stayed lifetime. So renewing bought twelve more months of
        access and not one new slot. A firm that renewed four times had paid
        four times for the same 250 vendors, and the meter climbed across
        renewals until it read 250/250 and sending stopped for good.

   Both failed in the same way: the thing being sold and the thing being
   counted were measured differently. Deriving BOTH from the financial year
   removes the gap rather than bridging it — there is no payment date in the
   window any more, so no renewal event to get wrong.

   It also matches how the module already thinks. MSME-1 is a half-yearly
   return, periods are identified by their financial year, and a firm talks
   about "the 2026-27 pack". See lib/msme/periods.ts.

   These helpers are the single place that decides what an org is entitled to
   for a year, so the four enforcement points (vendor list, single email send,
   bulk send, settings) can never drift apart on it.
   ───────────────────────────────────────────────────────────────────────── */

/** One financial year's pack. */
export interface MsmeYearPack {
  tier:          string
  vendor_limit:  number
  paid_at?:      string | null
}

/** Shape stored in org_feature_settings.config for feature_key='msme_pack'. */
export interface MsmePackConfig {
  /** Packs by financial year, keyed '2026-27'. The current shape. */
  years?:        Record<string, MsmeYearPack>

  /* ── Legacy flat shape ──────────────────────────────────────────────────
     One pack per org, with a rolling term. Still read, so no migration and
     no backfill are needed to deploy the financial-year model: a legacy row
     is taken to cover the financial year containing its paid_at, which is
     the year the firm was buying for however the term happened to be dated.

     Note what the flat shape cost: buying 2026-27 OVERWROTE 2025-26, because
     there was only ever one place to put a pack. `years` is what lets a firm
     hold both — which matters, because MSME-1 returns get filed late and a
     past year's entitlement has to survive. */
  tier?:         string
  vendor_limit?: number
  paid_at?:      string | null
  expires_at?:   string | null
}

/** Financial years look like '2026-27'. */
export function isValidFinancialYear(fy: unknown): fy is string {
  if (typeof fy !== 'string') return false
  const m = /^(\d{4})-(\d{2})$/.exec(fy.trim())
  // Reject '2026-28': the halves have to follow on.
  return !!m && m[2] === String((Number(m[1]) + 1) % 100).padStart(2, '0')
}

/** Indian financial years start on 1 April IST, not 1 April UTC. */
const IST_OFFSET = '+05:30'

/** The financial year containing an instant, e.g. '2026-27'. */
export function financialYearOf(iso: string): string {
  // Shifted into IST before the date is read: 1 April means 1 April in India,
  // and the 5½ hours either side of midnight belong to the Indian day.
  const ist = new Date(new Date(iso).getTime() + 5.5 * 3600 * 1000)
  const year  = ist.getUTCFullYear()
  const month = ist.getUTCMonth() + 1
  const start = month >= 4 ? year : year - 1
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`
}

/**
 * The window a financial year's slots are counted in: 1 April 00:00 IST to
 * the next 1 April 00:00 IST.
 *
 * Half-open on purpose. An inclusive "31 March" end would have to pick a time
 * of day, and whichever it picked would drop or double-count the sends made
 * on the last evening of the year.
 */
export function financialYearWindow(fy: string): { startIso: string; endExclusiveIso: string } {
  const start = Number(fy.slice(0, 4))
  return {
    startIso:        new Date(`${start}-04-01T00:00:00${IST_OFFSET}`).toISOString(),
    endExclusiveIso: new Date(`${start + 1}-04-01T00:00:00${IST_OFFSET}`).toISOString(),
  }
}

/**
 * The financial years a firm may buy: last year, this year, next year.
 *
 * Last year, because MSME-1 returns get filed late and a firm that signs up in
 * June may still owe the return for the year that just closed. Next year,
 * because a firm renewing in March should not have to wait until April. Beyond
 * that is almost certainly a typo or a probe, and a purchase recorded against
 * '1999-00' would sit in the config for ever.
 */
export function selectableFinancialYears(todayIso: string): string[] {
  const current = financialYearOf(todayIso)
  const start   = Number(current.slice(0, 4))
  const fy = (y: number) => `${y}-${String((y + 1) % 100).padStart(2, '0')}`
  return [fy(start - 1), current, fy(start + 1)]
}

/** 31 March of the financial year — the date a firm thinks of as the end. */
export function financialYearEnd(fy: string): string {
  return `${Number(fy.slice(0, 4)) + 1}-03-31`
}

export interface PackEntitlement {
  /** The tier covering this financial year, or 'free'. */
  tier:          string
  /** Vendor slots for this financial year, add-ons included. */
  vendorLimit:   number
  financialYear: string
  /** The window slot usage is counted in. */
  window:        { startIso: string; endExclusiveIso: string }
  /** 31 March of this financial year. */
  endsOn:        string
  /** True when a paid pack covers this financial year. */
  isPaid:        boolean
}

/** The pack covering one financial year, read from either config shape. */
function packForYear(
  cfg: MsmePackConfig | null | undefined,
  fy:  string,
): MsmeYearPack | null {
  if (!cfg) return null

  const direct = cfg.years?.[fy]
  if (direct && direct.tier && direct.tier !== 'free') return direct

  // Legacy flat row, mapped to the year it was bought in.
  if (cfg.tier && cfg.tier !== 'free' && cfg.paid_at && financialYearOf(cfg.paid_at) === fy) {
    return {
      tier:         cfg.tier,
      vendor_limit: cfg.vendor_limit ?? FREE_VENDOR_LIMIT,
      paid_at:      cfg.paid_at,
    }
  }
  return null
}

/**
 * What this org is entitled to for a given financial year.
 *
 * A year with no pack falls back to the free allowance — and that allowance
 * is per year too, for the same reason everything else is: the window is the
 * financial year, so treating free differently would be the one special case
 * in an otherwise uniform rule.
 *
 * Add-on slots are added on top. An add-on is bought outright rather than as
 * part of a year's subscription, so it is not tied to one and does not lapse
 * with it.
 *
 * There is no "expired" any more. A pack bought for 2025-26 still covers
 * 2025-26 when read in 2027, which is what a firm filing that year's return
 * late actually needs. Whether a year is in the past is the caller's
 * question, not this function's.
 */
export function resolvePackEntitlement(
  packConfig:    MsmePackConfig | null | undefined,
  financialYear: string,
  addonSlots:    number = 0,
): PackEntitlement {
  const window = financialYearWindow(financialYear)
  const endsOn = financialYearEnd(financialYear)
  const pack   = packForYear(packConfig, financialYear)

  if (!pack) {
    return {
      tier: 'free', vendorLimit: FREE_VENDOR_LIMIT + addonSlots,
      financialYear, window, endsOn, isPaid: false,
    }
  }
  return {
    tier: pack.tier, vendorLimit: pack.vendor_limit + addonSlots,
    financialYear, window, endsOn, isPaid: true,
  }
}
