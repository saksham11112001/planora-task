-- ============================================================================
-- Record a declaration the vendor sent outside the form, and stop chasing them
-- ============================================================================
--
-- THE SITUATION
--   A vendor replies to the request by email — "here is our Udyam
--   certificate" — instead of opening the magic link and filling the form.
--   The firm now has what it needs for Form MSME-1, but the declaration row
--   still reads `emailed`, so the daily cron keeps chasing a vendor who has
--   already answered.
--
--   There was no way to stop that, short of deleting the vendor, which would
--   consume a billing slot for nothing and destroy the audit trail.
--
-- WHAT THIS ADDS
--   source               how the declaration arrived: 'form' when the vendor
--                        filled it themselves, 'offline' when the firm keyed
--                        in what the vendor sent by email or on paper.
--   recorded_by          which member of the firm entered it. An offline
--                        record is someone's assertion about a document, and
--                        the audit trail should say whose.
--   offline_note         where it came from, in the firm's own words —
--                        "Udyam certificate emailed by Ravi on 12 Nov".
--
--   reminders_stopped_*  the separate case: stop chasing WITHOUT declaring
--                        anything. The vendor said they will send it later,
--                        or the partner is handling it by phone. Reversible,
--                        and it records who stopped it and why.
--
-- WHY source IS MIRRORED ONTO msme_vendors
--   The vendors list reads the mirrored columns on msme_vendors, not the
--   per-period table. Without the mirror a firm could not tell, from the list
--   it actually looks at, which declarations the vendor made and which the
--   firm entered on their behalf. That distinction matters: one is the
--   vendor's own statement, the other is staff transcription.
--
-- WHY consent_at IS DELIBERATELY NOT SET BY THE OFFLINE PATH
--   consent_at records DPDP consent captured at the moment of submission, by
--   a tick-box the vendor themselves saw. Nobody can tick that on a vendor's
--   behalf. An offline record therefore leaves it null, and `source` plus
--   `offline_note` carry the provenance instead. Nothing reads consent_at as
--   a gate, so leaving it null changes no behaviour — it just stops the row
--   claiming a consent event that never happened.
--
-- Safe to re-run.
-- ============================================================================

alter table msme_declarations
  add column if not exists source text not null default 'form',
  add column if not exists recorded_by uuid references users(id) on delete set null,
  add column if not exists offline_note text,
  add column if not exists reminders_stopped_at timestamptz,
  add column if not exists reminders_stopped_by uuid references users(id) on delete set null,
  add column if not exists reminders_stopped_reason text;

-- Added separately: ADD COLUMN ... CHECK would re-validate on every re-run,
-- and a named constraint can be checked for existence first.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'msme_declarations_source_check'
  ) then
    alter table msme_declarations
      add constraint msme_declarations_source_check
      check (source in ('form', 'offline'));
  end if;
end $$;

-- The mirror on the vendor master. Same default, so every existing vendor
-- reads as 'form', which is what they are.
alter table msme_vendors
  add column if not exists source text not null default 'form';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'msme_vendors_source_check'
  ) then
    alter table msme_vendors
      add constraint msme_vendors_source_check
      check (source in ('form', 'offline'));
  end if;
end $$;

-- The reminder cron's index is partial on status = 'emailed'. A paused chase
-- keeps that status — pausing is not answering — so the column belongs in the
-- index, or every run would read paused rows only to discard them.
drop index if exists msme_declarations_reminder_idx;
create index if not exists msme_declarations_reminder_idx
  on msme_declarations (org_id, period_end, email_count, last_emailed_at)
  where status = 'emailed' and reminders_stopped_at is null;

notify pgrst, 'reload schema';
