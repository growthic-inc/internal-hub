-- ============================================================
-- ASSET REQUESTS & RETURNS — close the self-approval gap and
-- add a real state machine (same bug class fixed for
-- reimbursements in 20261128120000_reimbursement_decision_guard.sql)
--
-- The live RLS on `asset_requests` / `asset_return_requests`
-- grants the People & Culture / Super Admin bypass (and, for
-- requests, the reporting-manager grant) with:
--   - no exclusion for the submitter deciding on their own
--     request — a People & Culture employee's OWN asset
--     request/return is reachable through their own HR bypass,
--   - no WITH CHECK at all — a Stage-1 manager (granted write
--     access via `manager_id = auth.uid()`) can write the
--     HR-only columns (`hr_status`, `hr_acted_by`, `hr_acted_at`)
--     directly and skip the Stage-2 HR decision entirely,
--   - no check on the row's *current* status before writing a
--     new one, and no optimistic-concurrency guard in the app
--     code that calls these policies, so two reviewers acting on
--     the same request can silently clobber each other.
--
-- Fix is the same shape as the reimbursements migration:
--   1. A BEFORE UPDATE trigger per table is the actual authority
--      on status transitions — strict state machine, unconditional
--      self-decision ban, and it resets the HR-only fields on any
--      Stage-1-only transition so they can't be pre-filled by a
--      manager's own update payload.
--   2. Every allowed transition is appended to an immutable audit
--      table.
--   3. The existing UPDATE policies gain a WITH CHECK backstop
--      (same reachable actors as before — this tightens *what* a
--      transition may do, not *who* may attempt one).
-- ============================================================

-- ── 1. Audit logs — written exclusively by the triggers below ──
CREATE TABLE IF NOT EXISTS asset_request_decisions (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id  UUID        NOT NULL REFERENCES asset_requests(id) ON DELETE CASCADE,
  from_status TEXT        NOT NULL,
  to_status   TEXT        NOT NULL,
  actor_id    UUID        REFERENCES employees(id) ON DELETE SET NULL,
  actor_role  TEXT,
  remarks     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_asset_request_decisions_request ON asset_request_decisions(request_id, created_at);

ALTER TABLE asset_request_decisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ard_select ON asset_request_decisions;
CREATE POLICY ard_select ON asset_request_decisions FOR SELECT TO authenticated USING (
  EXISTS (SELECT 1 FROM employees WHERE id = auth.uid() AND (role = 'super_admin' OR department = 'people_culture'))
  OR EXISTS (SELECT 1 FROM asset_requests r WHERE r.id = request_id AND r.requested_by = auth.uid())
);

CREATE TABLE IF NOT EXISTS asset_return_decisions (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  return_request_id UUID        NOT NULL REFERENCES asset_return_requests(id) ON DELETE CASCADE,
  from_status       TEXT        NOT NULL,
  to_status         TEXT        NOT NULL,
  actor_id          UUID        REFERENCES employees(id) ON DELETE SET NULL,
  actor_role        TEXT,
  remarks           TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_asset_return_decisions_request ON asset_return_decisions(return_request_id, created_at);

ALTER TABLE asset_return_decisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ard_return_select ON asset_return_decisions;
CREATE POLICY ard_return_select ON asset_return_decisions FOR SELECT TO authenticated USING (
  EXISTS (SELECT 1 FROM employees WHERE id = auth.uid() AND (role = 'super_admin' OR department = 'people_culture'))
  OR EXISTS (SELECT 1 FROM asset_return_requests r WHERE r.id = return_request_id AND r.returned_by = auth.uid())
);
-- No INSERT/UPDATE/DELETE policy for anyone on either audit table —
-- the trigger functions are SECURITY DEFINER and write as table owner.

-- ── 2. The state machines ───────────────────────────────────────

CREATE OR REPLACE FUNCTION _guard_asset_request_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  actor_id   UUID := auth.uid();
  actor_role TEXT;
  actor_dept TEXT;
  v_remarks  TEXT;
BEGIN
  -- Ordinary field edits (status unchanged) are governed by RLS alone.
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  -- Nobody decides on their own request, ever — this is the exact hole
  -- that let a People & Culture employee's own asset request be
  -- reachable through their own HR bypass.
  IF actor_id = OLD.requested_by THEN
    RAISE EXCEPTION 'You cannot decide on your own asset request.';
  END IF;

  SELECT role, department INTO actor_role, actor_dept FROM employees WHERE id = actor_id;

  IF OLD.status = 'pending_manager' AND NEW.status IN ('pending_hr', 'rejected') THEN
    IF NOT (actor_id = OLD.manager_id OR actor_role = 'super_admin') THEN
      RAISE EXCEPTION 'Only this request''s reporting manager or a Super Admin can act at this stage.';
    END IF;
    NEW.manager_status   := CASE WHEN NEW.status = 'rejected' THEN 'rejected' ELSE 'approved' END;
    NEW.manager_acted_at := coalesce(NEW.manager_acted_at, now());
    v_remarks := NEW.manager_note;
    -- Reset the HR-only fields so a manager's own update payload can
    -- never pre-fill (and thereby skip) the HR decision.
    NEW.hr_status   := NULL;
    NEW.hr_note      := NULL;
    NEW.hr_acted_by := NULL;
    NEW.hr_acted_at := NULL;

  ELSIF OLD.status = 'pending_hr' AND NEW.status IN ('approved', 'rejected') THEN
    IF NOT (actor_dept = 'people_culture' OR actor_role = 'super_admin') THEN
      RAISE EXCEPTION 'Only HR (People & Culture) or a Super Admin can decide on this request.';
    END IF;
    NEW.hr_status   := NEW.status;
    NEW.hr_acted_by := coalesce(NEW.hr_acted_by, actor_id);
    NEW.hr_acted_at := coalesce(NEW.hr_acted_at, now());
    v_remarks := NEW.hr_note;

  ELSE
    RAISE EXCEPTION 'Invalid asset request status change: % -> %', OLD.status, NEW.status;
  END IF;

  INSERT INTO asset_request_decisions (request_id, from_status, to_status, actor_id, actor_role, remarks)
  VALUES (NEW.id, OLD.status, NEW.status, actor_id, actor_role, v_remarks);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_asset_request_transition ON asset_requests;
CREATE TRIGGER trg_guard_asset_request_transition
  BEFORE UPDATE ON asset_requests
  FOR EACH ROW
  EXECUTE FUNCTION _guard_asset_request_transition();

CREATE OR REPLACE FUNCTION _guard_asset_return_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  actor_id   UUID := auth.uid();
  actor_role TEXT;
  actor_dept TEXT;
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  IF actor_id = OLD.returned_by THEN
    RAISE EXCEPTION 'You cannot decide on your own asset return request.';
  END IF;

  SELECT role, department INTO actor_role, actor_dept FROM employees WHERE id = actor_id;

  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
    IF NOT (actor_dept = 'people_culture' OR actor_role = 'super_admin') THEN
      RAISE EXCEPTION 'Only HR (People & Culture) or a Super Admin can decide on a return request.';
    END IF;
    NEW.hr_acted_by := coalesce(NEW.hr_acted_by, actor_id);
    NEW.hr_acted_at := coalesce(NEW.hr_acted_at, now());
  ELSE
    RAISE EXCEPTION 'Invalid asset return request status change: % -> %', OLD.status, NEW.status;
  END IF;

  INSERT INTO asset_return_decisions (return_request_id, from_status, to_status, actor_id, actor_role, remarks)
  VALUES (NEW.id, OLD.status, NEW.status, actor_id, actor_role, NEW.hr_notes);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_asset_return_transition ON asset_return_requests;
CREATE TRIGGER trg_guard_asset_return_transition
  BEFORE UPDATE ON asset_return_requests
  FOR EACH ROW
  EXECUTE FUNCTION _guard_asset_return_transition();

-- ── 3. WITH CHECK backstop on the existing UPDATE policies ──────
-- Same reachable set of actors as before (nothing newly locked
-- out) — this only adds a defense-in-depth guard so a direct
-- write can never land an 'approved' row without the right actor
-- even if a trigger above were ever disabled. The trigger remains
-- the real authority on *which* transition is valid.

DROP POLICY IF EXISTS "update_manager_or_hr" ON asset_requests;
CREATE POLICY "update_manager_or_hr" ON asset_requests FOR UPDATE TO authenticated
  USING (
    manager_id = auth.uid()
    OR EXISTS (SELECT 1 FROM employees WHERE id = auth.uid() AND (role = 'super_admin' OR department = 'people_culture'))
  )
  WITH CHECK (
    status <> 'approved'
    OR EXISTS (SELECT 1 FROM employees WHERE id = auth.uid() AND (role = 'super_admin' OR department = 'people_culture'))
  );

DROP POLICY IF EXISTS "return_requests_update" ON asset_return_requests;
CREATE POLICY "return_requests_update" ON asset_return_requests FOR UPDATE TO authenticated
  USING (
    EXISTS (SELECT 1 FROM employees WHERE id = auth.uid() AND (role = 'super_admin' OR department = 'people_culture'))
  )
  WITH CHECK (
    status <> 'approved'
    OR EXISTS (SELECT 1 FROM employees WHERE id = auth.uid() AND (role = 'super_admin' OR department = 'people_culture'))
  );
