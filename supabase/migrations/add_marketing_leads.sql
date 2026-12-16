-- Marketing lead capture for the public MSME landing page.
--
-- WHY A NEW TABLE RATHER THAN `leads`
-- -----------------------------------
-- `leads` is a CRM feature INSIDE the product: it is org-scoped, every read
-- filters by org_id, and it holds the leads our CUSTOMERS are chasing. A
-- stranger who fills in the form on msme.upfloat.co belongs to no org, so they
-- cannot be represented there without either inventing an org_id or breaking
-- the scoping every query in app/api/leads depends on.
--
-- `self_hosted_inquiries` is likewise org-scoped (org_id NOT NULL REFERENCES
-- organisations), so it cannot hold them either.
--
-- These are OUR prospects, not a customer's, so they live in their own table
-- with no org_id at all.
--
-- Idempotent, per supabase/migrations/README: safe to run twice.

CREATE TABLE IF NOT EXISTS marketing_leads (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL,
  name          TEXT,
  firm_name     TEXT,
  phone         TEXT,

  -- Where they came from. `source` is which form/page; the utm_* columns carry
  -- the campaign that delivered them, so the vendor-email footer link and any
  -- later channel can be told apart and measured.
  source        TEXT NOT NULL DEFAULT 'msme_landing',
  utm_source    TEXT,
  utm_medium    TEXT,
  utm_campaign  TEXT,
  landing_path  TEXT,

  -- Explicit, recorded consent to be emailed. Under the DPDP Act consent has
  -- to be demonstrable, not assumed, so it is stored per lead with the moment
  -- it was given rather than inferred from the row existing.
  consent       BOOLEAN NOT NULL DEFAULT false,
  consent_at    TIMESTAMPTZ,

  -- Abuse forensics WITHOUT retaining a raw identifier: a salted hash is
  -- enough to spot one source flooding the form, and cannot be read back into
  -- an IP address. Data minimisation is the point.
  ip_hash       TEXT,
  user_agent    TEXT,

  -- new | contacted | converted | junk
  status        TEXT NOT NULL DEFAULT 'new',
  converted_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  notes         TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ
);

-- One row per address. A second submission updates the existing row instead of
-- creating a twin, so the list never has to be deduplicated by hand before a
-- send.
--
-- The constraint is on the COLUMN, not on lower(email), and the capture
-- endpoint lowercases before writing. That is deliberate: ON CONFLICT can only
-- target a real unique index, and an index over the expression lower(email) is
-- not addressable by PostgREST's on_conflict parameter — the upsert would fail
-- on every call. Normalising on the way in gets case-insensitivity AND a
-- constraint the upsert can actually name.
CREATE UNIQUE INDEX IF NOT EXISTS idx_marketing_leads_email
  ON marketing_leads (email);

CREATE INDEX IF NOT EXISTS idx_marketing_leads_created
  ON marketing_leads (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_marketing_leads_status
  ON marketing_leads (status);

ALTER TABLE marketing_leads ENABLE ROW LEVEL SECURITY;

-- Service role only. The capture endpoint writes with the admin client and the
-- super-admin dashboard reads with it; no browser session ever touches this
-- table directly, so there is no anon or authenticated policy to get wrong.
-- Dropped first because CREATE POLICY has no IF NOT EXISTS.
DROP POLICY IF EXISTS "service role manages marketing_leads" ON marketing_leads;
CREATE POLICY "service role manages marketing_leads"
  ON marketing_leads FOR ALL
  TO service_role
  USING (true) WITH CHECK (true);
