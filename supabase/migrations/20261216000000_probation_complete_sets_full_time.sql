-- Marking an employee's probation as completed is supposed to mean they
-- now accrue leave like everyone else. But the monthly leave auto-credit
-- job (run_leave_auto_credit(), see 20260901000000_leave_auto_credit_policy.sql)
-- only checks employment_type = 'full_time' — it has no idea probation_completed
-- even exists. The two fields are set from completely independent controls in
-- the HR edit form, so ticking "Probation Completed" without also separately
-- switching Employment Type to "Full Time" leaves that person silently stuck
-- at zero leave credit forever, with the UI showing probation as cleared.
--
-- Fix at the DB layer (not just the UI) so this holds no matter what updates
-- the row — the HR edit form today, any future bulk-edit tool, script, or
-- direct API call. Only acts when employment_type is currently 'probation';
-- someone already full_time/intern/part_time/freelancer is left alone, and
-- HR can still override employment_type to something else in the same save
-- if that's genuinely what they meant (the trigger runs on the incoming row,
-- so an explicit employment_type change in the same UPDATE wins — see test 3).

CREATE OR REPLACE FUNCTION _auto_full_time_on_probation_complete()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.probation_completed = true
     AND coalesce(OLD.probation_completed, false) = false
     AND OLD.employment_type = 'probation'
     AND NEW.employment_type = 'probation' THEN
    NEW.employment_type := 'full_time';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_auto_full_time_on_probation_complete ON employees;
CREATE TRIGGER trg_auto_full_time_on_probation_complete
  BEFORE UPDATE ON employees
  FOR EACH ROW EXECUTE FUNCTION _auto_full_time_on_probation_complete();
