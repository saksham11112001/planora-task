-- Allow the two waiting statuses on tasks.status:
--   pending_senior — blocked on a senior / reviewer inside the firm
--   pending_client — blocked on the client sending something
--
-- WHY THIS IS DEFENSIVE
-- The tasks table was created before this migrations folder existed, so
-- nothing in the repo records how status is constrained. It may be:
--   (a) text with a CHECK constraint  → the constraint must be widened
--   (b) a Postgres enum type          → the labels must be added
--   (c) plain text, unconstrained     → nothing to do
-- This script detects which and does the right thing, so it is safe to run
-- without knowing the answer first. Idempotent: run it as many times as you like.
--
-- Run it in the Supabase SQL editor BEFORE deploying the code that writes
-- these values. Until it has run, case (a) or (b) would reject the write and
-- the PATCH would return a 500.
--
-- Each statement autocommits in the Supabase editor, which is why this is one
-- DO block rather than a transaction.

DO $$
DECLARE
  v_udt      text;
  v_enum     text;
  v_con      record;
  v_widened  boolean := false;
BEGIN
  -- What is the column actually made of?
  SELECT c.udt_name,
         CASE WHEN t.typtype = 'e' THEN c.udt_name ELSE NULL END
    INTO v_udt, v_enum
    FROM information_schema.columns c
    JOIN pg_type t ON t.typname = c.udt_name
   WHERE c.table_schema = 'public'
     AND c.table_name   = 'tasks'
     AND c.column_name  = 'status';

  IF v_udt IS NULL THEN
    RAISE EXCEPTION 'public.tasks.status not found — is this the right database?';
  END IF;

  -- ── Case (b): enum column. Add the two labels if missing. ─────────────────
  IF v_enum IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                    WHERE t.typname = v_enum AND e.enumlabel = 'pending_senior') THEN
      EXECUTE format('ALTER TYPE %I ADD VALUE %L', v_enum, 'pending_senior');
      RAISE NOTICE 'Added enum label pending_senior to %', v_enum;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                    WHERE t.typname = v_enum AND e.enumlabel = 'pending_client') THEN
      EXECUTE format('ALTER TYPE %I ADD VALUE %L', v_enum, 'pending_client');
      RAISE NOTICE 'Added enum label pending_client to %', v_enum;
    END IF;
    RAISE NOTICE 'tasks.status is enum %, labels ensured.', v_enum;
    RETURN;
  END IF;

  -- ── Case (a): text + CHECK. Widen every check that mentions status. ───────
  FOR v_con IN
    SELECT con.conname, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace ns ON ns.oid = rel.relnamespace
     WHERE ns.nspname = 'public'
       AND rel.relname = 'tasks'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) ILIKE '%status%'
  LOOP
    -- Already allows them? Leave it alone — keeps this re-runnable.
    IF v_con.def LIKE '%pending_senior%' AND v_con.def LIKE '%pending_client%' THEN
      RAISE NOTICE 'Constraint % already allows both values, skipping.', v_con.conname;
      v_widened := true;
      CONTINUE;
    END IF;

    RAISE NOTICE 'Replacing constraint % — was: %', v_con.conname, v_con.def;
    EXECUTE format('ALTER TABLE public.tasks DROP CONSTRAINT %I', v_con.conname);
    v_widened := true;
  END LOOP;

  IF v_widened THEN
    -- One constraint, named predictably, listing every status the app knows.
    -- Mirrors TaskStatus in types/index.ts and VALID_TASK_STATUSES in
    -- app/api/tasks/route.ts. 'in_progress' is retired (see
    -- remove_in_progress_status.sql) but stays permitted so any row that
    -- survived that backfill does not block this constraint being added.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tasks_status_check') THEN
      ALTER TABLE public.tasks
        ADD CONSTRAINT tasks_status_check
        CHECK (status IN ('todo','pending_senior','pending_client',
                          'in_progress','in_review','completed','cancelled'));
      RAISE NOTICE 'Added tasks_status_check allowing the two pending statuses.';
    END IF;
  ELSE
    RAISE NOTICE 'tasks.status is unconstrained text — nothing to widen.';
  END IF;
END $$;

-- Verify: should list the two new statuses as permitted.
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'tasks_status_check';
