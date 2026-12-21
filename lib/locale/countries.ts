/**
 * Country / region profiles for internationalisation.
 *
 * India (IN) is the launch market (ICAI / CA firms) and the default for all
 * existing orgs. Other profiles cover the planned international rollout to
 * CA/CPA firms. Each profile drives:
 *   - currency + Intl locale used by fmtCurrency / fmtDate
 *   - IANA timezone for "today" calculations on user-facing views
 *   - per-country plan pricing (monthly + annual effective monthly)
 *   - which compliance catalogue applies (only IN has the ICAI catalogue today)
 */

export interface PlanPrice {
  monthly: number
  annual: number   // effective per-month price when billed annually
}

export interface CountryProfile {
  code: string
  name: string
  flag: string
  currency: string          // ISO 4217
  currencySymbol: string
  locale: string            // BCP 47, used for Intl formatting
  timezone: string          // IANA, default org timezone
  fiscalYearStart: number   // 1-12 (month). India: April (4). Most others: January.
  /**
   * Indirect tax added on top of the listed price, as a fraction.
   *
   * India is 0.18 (IGST) because upFloat is supplied domestically there.
   * Everywhere else is 0: supplying a service to a recipient outside India
   * is an export, which is zero-rated under the IGST Act, so an 18% line on
   * an Australian invoice would be the wrong amount collected AND a document
   * the customer cannot claim anything against. Zero-rating is a filing
   * position (LUT, or pay-and-refund) — confirm it is in place before
   * invoicing abroad.
   */
  gstRate: number
  dateHint: string          // human sample of the preferred format
  complianceCatalogue: 'icai' | 'none'  // statutory task catalogue available
  professionalBody: string  // shown in marketing/onboarding copy
  pricing: { starter: PlanPrice; pro: PlanPrice; business: PlanPrice }
}

export const DEFAULT_COUNTRY = 'IN'

export const COUNTRIES: Record<string, CountryProfile> = {
  IN: {
    code: 'IN', name: 'India', flag: '🇮🇳',
    currency: 'INR', currencySymbol: '₹', locale: 'en-IN',
    timezone: 'Asia/Kolkata', fiscalYearStart: 4, gstRate: 0.18, dateHint: '31 Mar 2026',
    complianceCatalogue: 'icai', professionalBody: 'ICAI (Chartered Accountants)',
    pricing: { starter: { monthly: 999, annual: 799 }, pro: { monthly: 2499, annual: 1999 }, business: { monthly: 4999, annual: 3999 } },
  },
  US: {
    code: 'US', name: 'United States', flag: '🇺🇸',
    currency: 'USD', currencySymbol: '$', locale: 'en-US',
    timezone: 'America/New_York', fiscalYearStart: 1, gstRate: 0, dateHint: 'Mar 31, 2026',
    complianceCatalogue: 'none', professionalBody: 'AICPA (CPAs)',
    pricing: { starter: { monthly: 29, annual: 23 }, pro: { monthly: 79, annual: 63 }, business: { monthly: 149, annual: 119 } },
  },
  GB: {
    code: 'GB', name: 'United Kingdom', flag: '🇬🇧',
    currency: 'GBP', currencySymbol: '£', locale: 'en-GB',
    timezone: 'Europe/London', fiscalYearStart: 4, gstRate: 0, dateHint: '31 Mar 2026',
    complianceCatalogue: 'none', professionalBody: 'ICAEW / ACCA',
    pricing: { starter: { monthly: 25, annual: 20 }, pro: { monthly: 65, annual: 52 }, business: { monthly: 125, annual: 99 } },
  },
  CA: {
    code: 'CA', name: 'Canada', flag: '🇨🇦',
    currency: 'CAD', currencySymbol: 'CA$', locale: 'en-CA',
    timezone: 'America/Toronto', fiscalYearStart: 1, gstRate: 0, dateHint: 'Mar 31, 2026',
    complianceCatalogue: 'none', professionalBody: 'CPA Canada',
    pricing: { starter: { monthly: 39, annual: 31 }, pro: { monthly: 99, annual: 79 }, business: { monthly: 199, annual: 159 } },
  },
  AU: {
    code: 'AU', name: 'Australia', flag: '🇦🇺',
    currency: 'AUD', currencySymbol: 'A$', locale: 'en-AU',
    timezone: 'Australia/Sydney', fiscalYearStart: 7, gstRate: 0, dateHint: '31 Mar 2026',
    complianceCatalogue: 'none', professionalBody: 'CA ANZ / CPA Australia',
    pricing: { starter: { monthly: 45, annual: 36 }, pro: { monthly: 115, annual: 92 }, business: { monthly: 219, annual: 175 } },
  },
  AE: {
    code: 'AE', name: 'United Arab Emirates', flag: '🇦🇪',
    currency: 'AED', currencySymbol: 'AED', locale: 'en-AE',
    timezone: 'Asia/Dubai', fiscalYearStart: 1, gstRate: 0, dateHint: '31 Mar 2026',
    complianceCatalogue: 'none', professionalBody: 'Accountants & Auditors (UAE)',
    pricing: { starter: { monthly: 109, annual: 87 }, pro: { monthly: 289, annual: 231 }, business: { monthly: 549, annual: 439 } },
  },
  SG: {
    code: 'SG', name: 'Singapore', flag: '🇸🇬',
    currency: 'SGD', currencySymbol: 'S$', locale: 'en-SG',
    timezone: 'Asia/Singapore', fiscalYearStart: 1, gstRate: 0, dateHint: '31 Mar 2026',
    complianceCatalogue: 'none', professionalBody: 'ISCA',
    pricing: { starter: { monthly: 39, annual: 31 }, pro: { monthly: 105, annual: 84 }, business: { monthly: 199, annual: 159 } },
  },
}

export function getCountry(code: string | null | undefined): CountryProfile {
  return COUNTRIES[(code ?? '').toUpperCase()] ?? COUNTRIES[DEFAULT_COUNTRY]
}

export function isValidCountry(code: unknown): code is string {
  return typeof code === 'string' && code.toUpperCase() in COUNTRIES
}

/**
 * The display names the signup wizard offers, mapped to ISO codes.
 *
 * app/onboarding/page.tsx collects a name ('Australia'), not a code, and
 * filed it under organisations.marketing_data where nothing ever read it.
 * The locale layer needs the code. The map lives here, beside the profiles,
 * because the form's option list and this map have to agree and splitting
 * them across files is how they stop agreeing.
 *
 * A name with no profile ('South Africa', 'Other') returns null so the
 * caller falls back deliberately rather than silently landing on India.
 */
const NAME_TO_CODE: Record<string, string> = {
  'india':                'IN',
  'united states':        'US',
  'usa':                  'US',
  'united kingdom':       'GB',
  'uk':                   'GB',
  'canada':               'CA',
  'australia':            'AU',
  'singapore':            'SG',
  'uae':                  'AE',
  'united arab emirates': 'AE',
}

export function countryCodeFromName(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null
  const key = name.trim().toLowerCase()
  if (!key) return null
  if (key.toUpperCase() in COUNTRIES) return key.toUpperCase()   // already a code
  return NAME_TO_CODE[key] ?? null
}

export type BillingCycle = 'monthly' | 'annual'

export interface PlanCharge {
  /** Price before tax, in the currency's minor unit (paise, cents). */
  baseMinor:   number
  /** Tax added, in the minor unit. 0 where gstRate is 0. */
  taxMinor:    number
  /** What the gateway is actually told to charge: base + tax. */
  amountMinor: number
  currency:    string
  taxRate:     number
  /** 'IGST @ 18%', or '' when no tax applies. For the invoice. */
  taxLabel:    string
}

/**
 * What a plan costs this country, as the gateway needs it.
 *
 * The single source of truth for both the price shown on the billing page
 * and the amount the server charges. They used to be two: the page read
 * COUNTRIES[...].pricing while app/api/settings/billing/route.ts held its own
 * PLAN_PAISE table and always charged INR — so an Australian firm was quoted
 * A$115/mo and billed ₹2,948.82. One function, read by both, is the only
 * arrangement where that cannot drift again.
 *
 * Returns null for a plan with no price (including 'free'), which callers
 * should treat as an invalid plan.
 */
export function planCharge(
  countryCode: string | null | undefined,
  plan:        string,
  cycle:       string,
): PlanCharge | null {
  const profile = getCountry(countryCode)
  const price   = (profile.pricing as Record<string, PlanPrice | undefined>)[plan]
  if (!price) return null

  // pricing holds whole currency units, and `annual` is quoted as an
  // EFFECTIVE MONTHLY, so a year costs twelve of them.
  const majorUnits = cycle === 'annual' ? price.annual * 12 : price.monthly
  const baseMinor  = Math.round(majorUnits * 100)

  // Deliberately the same expression the INR-only route used,
  // Math.round(base * 1.18), so no Indian charge moves by a single paisa.
  const amountMinor = Math.round(baseMinor * (1 + profile.gstRate))

  return {
    baseMinor,
    taxMinor: amountMinor - baseMinor,
    amountMinor,
    currency: profile.currency,
    taxRate:  profile.gstRate,
    taxLabel: profile.gstRate > 0 ? `IGST @ ${Math.round(profile.gstRate * 100)}%` : '',
  }
}

/** A minor-unit amount rendered in a country's own currency and locale. */
export function formatMinor(countryCode: string | null | undefined, minor: number): string {
  const p = getCountry(countryCode)
  return new Intl.NumberFormat(p.locale, {
    style: 'currency', currency: p.currency,
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(minor / 100)
}

/** "Today" (YYYY-MM-DD) in the given country's timezone — server-safe. */
export function todayInCountry(code: string | null | undefined): string {
  const tz = getCountry(code).timezone
  // en-CA reliably formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date())
}
