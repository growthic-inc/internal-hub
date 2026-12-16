-- ============================================================
-- REIMBURSEMENTS — close the self-approval gap and add a real
-- state machine (bug: HR requests rejected by the Super Admin
-- were later showing up "approved and ready to pay")
--
-- The live RLS on `reimbursements` had drifted into three
-- independently-written, overlapping UPDATE policies:
--   - reimb_update                             (role-based)
--   - people_culture_can_update_reimbursements  (department-based)
--   - reimb_update_hrms                         (portal-access-based)
-- Postgres ORs them together, so the net behaviour is the union
-- of the loosest clause of each:
--   - people_culture_can_update_reimbursements had NO self
--     exclusion at all — any active People & Culture employee
--     could set ANY row's status (including their OWN) to
--     anything except 'paid'.
--   - reimb_update_hrms had no WITH CHECK at all — anyone with
--     HRMS portal access (not necessarily Finance/Super Admin)
--     could push someone else's claim straight to 'paid'.
--   - None of the three — nor the app code that calls them —
--     ever checked the row's *current* status before writing a
--     new one, so two reviewers acting on the same pending
--     request could silently clobber each other (last write wins).
--
-- Fix is layered so it holds regardless of which RLS branch lets
-- a given UPDATE through, and regardless of whether a future code
-- path remembers to guard against a stale read:
--   1. One consolidated UPDATE policy replaces the three above —
--      same reachable set of actors as before (nothing is newly
--      locked out), so this migration only tightens *what* a
--      transition is allowed to do, not *who* can attempt one.
--   2. A BEFORE UPDATE trigger is the actual authority on status
--      changes: it enforces a strict state machine and
--      unconditionally bans anyone from deciding on their own
--      request. Every call site — current or future, UI or a
--      direct API call — goes through it.
--   3. Every status change it allows is appended to an immutable
--      audit table, so "who decided what, when" is a query
--      instead of forensic guesswork.
-- ============================================================

-- ── 1. Audit log — written exclusively by the trigger below ────
CREATE TABLE IF NOT EXISTS reimbursement_decisions (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  reimbursement_id UUID        NOT NULL REFERENCES reimbursements(id) ON DELETE CASCADE,
  from_status      TEXT        NOT NULL,
  to_status        TEXT        NOT NULL,
  actor_id         UUID        REFERENCES employees(id) ON DELETE SET NULL,
  actor_role       TEXT,
  remarks          TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reimb_decisions_reimbursement ON reimbursement_decisions(reimbursement_id, created_at);

ALTER TABLE reimbursement_decisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rd_select ON reimbursement_decisions;
CREATE POLICY rd_select ON reimbursement_decisions FOR SELECT TO authenticated USING (
  get_my_role() = 'super_admin'
  OR hrms_portal_access()
  OR EXISTS (SELECT 1 FROM reimbursements r WHERE r.id = reimbursement_id AND r.employee_id = auth.uid())
);
-- No INSERT/UPDATE/DELETE policy for anyone — the trigger function
-- is SECURITY DEFINER and writes as table owner. There is no other
-- way to put a row in this table from the API.

-- ── 2. The state machine ────────────────────────────────────────
CREATE OR REPLACE FUNCTION _guard_reimbursement_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  actor_id         UUID    := auth.uid();
  actor_role       TEXT    := get_my_role();
  actor_has_portal BOOLEAN := hrms_portal_access();
  actor_is_finance BOOLEAN;
  submitter_is_pc  BOOLEAN;
BEGIN
  -- Ordinary field edits (status unchanged) are governed by RLS
  -- alone — e.g. the owner tidying up a still-pending submission.
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  -- Nobody decides on their own request, ever. This is the exact
  -- hole that let an HR/People & Culture employee flip their own
  -- rejected request back to 'approved' themselves.
  IF actor_id = OLD.employee_id THEN
    RAISE EXCEPTION 'You cannot change the status of your own reimbursement request.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM employees e
    LEFT JOIN departments d ON d.id = e.department_id
    WHERE e.id = OLD.employee_id
      AND (d.system_key = 'people_culture' OR e.department = 'people_culture')
  ) INTO submitter_is_pc;

  -- `employees.role` can only ever be 'super_admin', 'admin' or 'employee'
  -- today (the CHECK constraint was narrowed in 20260722000000_add_admin_role.sql)
  -- — 'hr' and 'finance' role values are dead. The real authority model,
  -- per HRMSApp.hasAccess() (hrms/assets/js/app.js), is simply "anyone who
  -- has an HRMS portal_access grant, or a super_admin, may act on any HRMS
  -- screen" — department is what actually distinguishes Finance from HR
  -- today, not role.
  SELECT EXISTS (
    SELECT 1 FROM employees e
    LEFT JOIN departments d ON d.id = e.department_id
    WHERE e.id = actor_id
      AND (d.system_key = 'finance' OR e.department = 'finance')
  ) INTO actor_is_finance;

  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
    IF submitter_is_pc THEN
      IF actor_role <> 'super_admin' THEN
        RAISE EXCEPTION 'Only a Super Admin can decide on a People & Culture employee''s own request.';
      END IF;
    ELSIF NOT (actor_has_portal OR actor_role = 'super_admin') THEN
      RAISE EXCEPTION 'You do not have permission to approve or reject reimbursement requests.';
    END IF;

  ELSIF OLD.status = 'approved' AND NEW.status = 'paid' THEN
    IF NOT (actor_is_finance OR actor_role = 'super_admin') THEN
      RAISE EXCEPTION 'Only Finance or a Super Admin can mark a claim as paid.';
    END IF;
    NEW.paid_by := coalesce(NEW.paid_by, actor_id);
    NEW.paid_at := coalesce(NEW.paid_at, now());

  ELSIF OLD.status = 'approved' AND NEW.status IN ('rejected', 'pending') THEN
    -- Correcting an approval before it's paid — Super Admin only.
    IF actor_role <> 'super_admin' THEN
      RAISE EXCEPTION 'Only a Super Admin can reverse an approved request.';
    END IF;

  ELSIF OLD.status = 'rejected' AND NEW.status = 'pending' THEN
    -- Reopening a mistaken rejection sends it back for a fresh
    -- decision — never straight back to 'approved' — and only a
    -- Super Admin may do it.
    IF actor_role <> 'super_admin' THEN
      RAISE EXCEPTION 'Only a Super Admin can reopen a rejected request.';
    END IF;
    NEW.rejection_comment := NULL;
    NEW.approved_by       := NULL;

  ELSE
    RAISE EXCEPTION 'Invalid reimbursement status change: % -> %', OLD.status, NEW.status;
  END IF;

  INSERT INTO reimbursement_decisions (reimbursement_id, from_status, to_status, actor_id, actor_role, remarks)
  VALUES (NEW.id, OLD.status, NEW.status, actor_id, actor_role,
          CASE WHEN NEW.status = 'rejected' THEN NEW.rejection_comment ELSE NEW.hr_remarks END);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_reimbursement_transition ON reimbursements;
CREATE TRIGGER trg_guard_reimbursement_transition
  BEFORE UPDATE ON reimbursements
  FOR EACH ROW
  EXECUTE FUNCTION _guard_reimbursement_transition();

-- ── 3. Collapse the three overlapping UPDATE policies into one ──
-- Same reachable set of actors as the union of the three policies
-- being replaced — this migration tightens the state machine
-- (step 2), not who may attempt an update.
DROP POLICY IF EXISTS "reimb_update"                            ON reimbursements;
DROP POLICY IF EXISTS "people_culture_can_update_reimbursements" ON reimbursements;
DROP POLICY IF EXISTS "reimb_update_hrms"                        ON reimbursements;

CREATE POLICY "reimb_update" ON reimbursements FOR UPDATE
  USING (
    (employee_id = auth.uid() AND status = 'pending')
    OR get_my_role() = 'super_admin'
    OR get_my_role() = 'hr'
    OR get_my_role() = 'finance'
    OR hrms_portal_access()
    OR EXISTS (
      SELECT 1 FROM employees
      WHERE id = auth.uid() AND department = 'people_culture' AND status = 'active'
    )
  )
  WITH CHECK (
    -- The trigger is the real authority on *whether* a given
    -- transition is valid; this is a defense-in-depth backstop so
    -- a direct write can never land a 'paid' row without the right
    -- role even if the trigger were ever disabled.
    status <> 'paid' OR get_my_role() IN ('finance', 'super_admin')
  );
