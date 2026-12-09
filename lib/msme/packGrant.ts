/**
 * Recording that an org has bought a pack for a financial year.
 *
 * One place, because three call it: the 100% coupon grant and the client-side
 * verify in app/api/msme/pay, and the Razorpay webhook. They had three copies
 * of the same upsert, which is how two of them ended up writing a rolling
 * 12-month expires_at while the third wrote a coupon-length one.
 *
 * THE BUG THIS CLOSES
 * -------------------
 * The config held ONE pack: `{ tier, vendor_limit, paid_at, expires_at }`. So
 * buying 2026-27 overwrote 2025-26 outright — the earlier year simply ceased
 * to exist, which is what left a firm that had paid for two years holding
 * entitlement for one. Packs are now keyed by financial year, and a legacy
 * flat pack is carried into the map before anything is added to it, so the
 * year it covered survives the first new purchase.
 *
 * Read-modify-write, deliberately. Postgres cannot merge one key of a JSONB
 * column through PostgREST, and the alternative — a row per year — would need
 * a migration applied by hand, which this project has a documented history of
 * deploying out of step with code. Purchases are rare and serialised behind
 * the msme_pack_payments idempotency check, so the window where two could
 * interleave is not reachable in practice.
 */
import {
  financialYearOf,
  FREE_VENDOR_LIMIT,
  type MsmePackConfig,
  type MsmeYearPack,
} from './packs.ts'

/** Service-role client. Callers have already resolved org_id and gated. */
type Admin = { from: (t: string) => any }

export async function grantYearPack(
  admin:         Admin,
  orgId:         string,
  financialYear: string,
  pack:          { tier: string; vendor_limit: number },
  paidAtIso:     string,
): Promise<void> {
  const { data: row } = await admin
    .from('org_feature_settings').select('config')
    .eq('org_id', orgId).eq('feature_key', 'msme_pack').maybeSingle()

  const cfg   = (row?.config ?? {}) as MsmePackConfig
  const years: Record<string, MsmeYearPack> = { ...(cfg.years ?? {}) }

  // Carry a legacy flat pack across first, and never over a year that is
  // already in the map — an explicit purchase outranks an inferred one.
  if (cfg.tier && cfg.tier !== 'free' && cfg.paid_at) {
    const legacyFy = financialYearOf(cfg.paid_at)
    if (!years[legacyFy]) {
      years[legacyFy] = {
        tier:         cfg.tier,
        vendor_limit: cfg.vendor_limit ?? FREE_VENDOR_LIMIT,
        paid_at:      cfg.paid_at,
      }
    }
  }

  years[financialYear] = {
    tier:         pack.tier,
    vendor_limit: pack.vendor_limit,
    paid_at:      paidAtIso,
  }

  // Writing `{ years }` alone drops the legacy flat keys, which is intended:
  // they have just been folded into the map, and leaving them would mean two
  // places claiming to say what the org owns.
  await admin.from('org_feature_settings').upsert(
    { org_id: orgId, feature_key: 'msme_pack', is_enabled: true, config: { years } },
    { onConflict: 'org_id,feature_key' },
  )
}
