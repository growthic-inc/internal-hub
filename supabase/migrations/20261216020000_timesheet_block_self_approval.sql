-- ts_update's RLS policy lets an employee UPDATE their own timesheet row
-- (needed so they can edit a draft) with no WITH CHECK distinguishing
-- "editing my own draft" from "approving/rejecting my own entry" -- and
-- there is no trigger on this table today. So nothing at the DB layer
-- stops `UPDATE timesheets SET status='approved', approved_by=<anyone>
-- WHERE id=<my own entry>`, run directly against Supabase. The UI never
-- exposes this (the Approve button is gated client-side by
-- _canApproveEmployee), but that's a convenience, not an enforcement
-- boundary -- same bug class as the reimbursements and asset-requests
-- self-approval gaps closed earlier. Block it at the DB layer so it
-- holds no matter what updates the row.

CREATE OR REPLACE FUNCTION _block_self_timesheet_approval()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  caller_id uuid;
BEGIN
  IF NEW.status IN ('approved', 'rejected') AND NEW.status IS DISTINCT FROM OLD.status THEN
    SELECT id INTO caller_id FROM employees WHERE email = auth.email();
    IF caller_id = NEW.employee_id THEN
      RAISE EXCEPTION 'You cannot approve or reject your own timesheet entry.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_self_timesheet_approval ON timesheets;
CREATE TRIGGER trg_block_self_timesheet_approval
  BEFORE UPDATE ON timesheets
  FOR EACH ROW EXECUTE FUNCTION _block_self_timesheet_approval();
