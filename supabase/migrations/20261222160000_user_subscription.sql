-- Workshop subscriptions managed only from the admin user fiche.
-- Users can read their household subscription; they cannot change it.

ALTER TABLE credit
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS user_subscription (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT false,
  start_date DATE,
  monthly_credits NUMERIC NOT NULL DEFAULT 0 CHECK (monthly_credits >= 0),
  deactivated_at TIMESTAMPTZ,
  credits_usable_until DATE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT user_subscription_active_requires_start
    CHECK (
      NOT is_active
      OR (start_date IS NOT NULL AND monthly_credits > 0)
    )
);

CREATE TABLE IF NOT EXISTS subscription_credit_grant (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  period_date DATE NOT NULL,
  credits NUMERIC NOT NULL CHECK (credits > 0),
  credit_id UUID REFERENCES credit(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, period_date)
);

CREATE INDEX IF NOT EXISTS idx_subscription_credit_grant_user_id
  ON subscription_credit_grant (user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_subscription_idempotency
  ON credit (payment_type)
  WHERE payment_type LIKE 'subscription:%'
     OR payment_type LIKE 'subscription_expiry:%';

ALTER TABLE user_subscription ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_credit_grant ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON user_subscription TO authenticated;
GRANT SELECT ON subscription_credit_grant TO authenticated;
GRANT ALL ON user_subscription TO service_role;
GRANT ALL ON subscription_credit_grant TO service_role;

DROP POLICY IF EXISTS "Users can view household subscription" ON user_subscription;
CREATE POLICY "Users can view household subscription"
  ON user_subscription FOR SELECT
  TO authenticated
  USING (user_id = public.shared_account_user_id());

DROP POLICY IF EXISTS "Users can view household subscription grants" ON subscription_credit_grant;
CREATE POLICY "Users can view household subscription grants"
  ON subscription_credit_grant FOR SELECT
  TO authenticated
  USING (user_id = public.shared_account_user_id());
