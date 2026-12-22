-- Track one-month credit expiry reminder emails so each user/date is notified once.

CREATE TABLE IF NOT EXISTS credit_expiry_reminder_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expiry_date DATE NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, expiry_date)
);

CREATE INDEX IF NOT EXISTS idx_credit_expiry_reminder_log_user_id
  ON credit_expiry_reminder_log (user_id);

ALTER TABLE credit_expiry_reminder_log ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON credit_expiry_reminder_log TO authenticated;
GRANT ALL ON credit_expiry_reminder_log TO service_role;

DROP POLICY IF EXISTS "Admins can view credit expiry reminder logs" ON credit_expiry_reminder_log;
CREATE POLICY "Admins can view credit expiry reminder logs"
  ON credit_expiry_reminder_log FOR SELECT
  TO authenticated
  USING (((SELECT auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin');
