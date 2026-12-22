-- Credit packs expire one year after purchase. Expired leftovers go to the
-- common pot unless the household opted out.

ALTER TABLE user_profile
  ADD COLUMN IF NOT EXISTS refuse_expired_credits_to_common_pot BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS credit_common_pot (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source_credit_id UUID NOT NULL REFERENCES credit(id) ON DELETE CASCADE,
  ledger_credit_id UUID REFERENCES credit(id) ON DELETE SET NULL,
  amount NUMERIC NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (ledger_credit_id)
);

CREATE INDEX IF NOT EXISTS idx_credit_common_pot_user_id
  ON credit_common_pot (user_id);

CREATE INDEX IF NOT EXISTS idx_credit_expires_at
  ON credit (expires_at)
  WHERE expires_at IS NOT NULL;

DROP INDEX IF EXISTS idx_credit_subscription_idempotency;
CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_subscription_idempotency
  ON credit (payment_type)
  WHERE payment_type LIKE 'subscription:%'
     OR payment_type LIKE 'subscription_expiry:%'
     OR payment_type LIKE 'credit_expiry:%'
     OR payment_type LIKE 'credit_common_pot:%';

-- Backfill pack purchases: usable through the anniversary day in Paris.
UPDATE credit
SET expires_at = (
  (
    ((created_at AT TIME ZONE 'Europe/Paris')::date + INTERVAL '1 year')::timestamp
    + TIME '23:59'
  ) AT TIME ZONE 'Europe/Paris'
)
WHERE expires_at IS NULL
  AND amount > 0
  AND (
    payment_type = 'square:credit_pack'
    OR payment_type LIKE 'square:credit_pack:%'
    OR payment_type LIKE 'square:discovery:%'
  );

ALTER TABLE credit_common_pot ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON credit_common_pot TO authenticated;
GRANT ALL ON credit_common_pot TO service_role;

DROP POLICY IF EXISTS "Admins can view common pot" ON credit_common_pot;
CREATE POLICY "Admins can view common pot"
  ON credit_common_pot FOR SELECT
  TO authenticated
  USING ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
