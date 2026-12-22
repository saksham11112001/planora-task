-- ============================================================================
-- Record that a form link was shared by hand, not emailed
-- ============================================================================
--
-- THE SITUATION
--   "Copy link" generates a vendor's magic link without sending anything, so
--   the firm can paste it into WhatsApp. That path deliberately does not touch
--   email_count — no email was sent, and it must not consume a chase.
--
--   The consequence was a vendor who answers that link showing up in the list
--   as "Submitted ✓" with "0/5" in the Emails column, and nothing anywhere
--   saying how they were reached. Four vendors in one firm's list looked
--   exactly like a bug: a response recorded against a vendor who, as far as
--   every number on the screen was concerned, had never been contacted.
--
--   It also skewed the progress banner, which counted anyone with no emails as
--   "still haven't been contacted" — including vendors who had already replied.
--
-- WHAT THIS ADDS
--   link_copied_at   when a link for this period was last copied for sharing.
--   link_copied_by   who copied it. Same reasoning as recorded_by on an
--                    offline declaration: reaching a vendor outside the system
--                    is someone's action, and the audit trail should say
--                    whose.
--
-- WHY ON THE DECLARATION AND NOT THE VENDOR
--   A token is bound to one half-year (see period_end on msme_tokens), so the
--   act of sharing a link belongs to that half-year too. A link copied last
--   September says nothing about whether this March has been chased, and a
--   column on msme_vendors could not tell those apart.
--
-- WHY NOT JUST INFER IT
--   "Responded with email_count = 0, so somebody must have shared the link"
--   is a guess that is right most of the time and silently wrong the rest:
--   it would also label a vendor whose email log was lost, or one migrated in
--   from a previous system. Recording the act costs one column and is true.
--
-- NOT A CHASE
--   This is deliberately NOT email_count. Copying a link does not consume a
--   reminder, does not move the vendor to 'emailed', and does not stop the
--   cron from emailing them properly later. It is provenance, not progress.
--
-- Safe to re-run.
-- ============================================================================

alter table msme_declarations
  add column if not exists link_copied_at timestamptz,
  add column if not exists link_copied_by uuid references users(id) on delete set null;

notify pgrst, 'reload schema';
