-- Central common-pot ledger: incoming expired credits and admin redistributions.

ALTER TABLE credit_common_pot
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

UPDATE credit_common_pot AS pot
SET expires_at = credit.expires_at
FROM credit
WHERE pot.source_credit_id = credit.id
  AND pot.expires_at IS NULL;

CREATE TABLE IF NOT EXISTS credit_common_pot_redistribution (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  beneficiary_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  amount NUMERIC NOT NULL CHECK (amount > 0),
  ledger_credit_id UUID REFERENCES credit(id) ON DELETE SET NULL,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_credit_common_pot_redistribution_beneficiary
  ON credit_common_pot_redistribution (beneficiary_user_id);

CREATE INDEX IF NOT EXISTS idx_credit_common_pot_redistribution_created_at
  ON credit_common_pot_redistribution (created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_common_pot_grant_idempotency
  ON credit (payment_type)
  WHERE payment_type LIKE 'common_pot:%';

ALTER TABLE credit_common_pot_redistribution ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON credit_common_pot_redistribution TO authenticated;
GRANT ALL ON credit_common_pot_redistribution TO service_role;

DROP POLICY IF EXISTS "Admins can view common pot redistributions" ON credit_common_pot_redistribution;
CREATE POLICY "Admins can view common pot redistributions"
  ON credit_common_pot_redistribution FOR SELECT
  TO authenticated
  USING ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

CREATE OR REPLACE FUNCTION public.reattribute_common_pot_credits(
  p_beneficiary_user_id UUID,
  p_amount NUMERIC,
  p_admin_id UUID
)
RETURNS TABLE (redistribution_id UUID, ledger_credit_id UUID)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_available NUMERIC;
  v_credit_id UUID;
  v_redistribution_id UUID;
BEGIN
  IF p_beneficiary_user_id IS NULL THEN
    RAISE EXCEPTION 'Utilisateur bénéficiaire manquant';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Le nombre de crédits doit être supérieur à 0';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('credit_common_pot'));

  SELECT
    COALESCE((SELECT SUM(amount) FROM credit_common_pot), 0)
    - COALESCE((SELECT SUM(amount) FROM credit_common_pot_redistribution), 0)
  INTO v_available;

  IF p_amount > v_available THEN
    RAISE EXCEPTION 'Solde du pot commun insuffisant';
  END IF;

  INSERT INTO credit (user_id, amount, payment_type)
  VALUES (p_beneficiary_user_id, p_amount, 'common_pot_pending')
  RETURNING id INTO v_credit_id;

  INSERT INTO credit_common_pot_redistribution (
    beneficiary_user_id,
    amount,
    ledger_credit_id,
    created_by
  )
  VALUES (
    p_beneficiary_user_id,
    p_amount,
    v_credit_id,
    p_admin_id
  )
  RETURNING id INTO v_redistribution_id;

  UPDATE credit
  SET payment_type = 'common_pot:' || v_redistribution_id::text
  WHERE id = v_credit_id;

  redistribution_id := v_redistribution_id;
  ledger_credit_id := v_credit_id;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.reattribute_common_pot_credits(UUID, NUMERIC, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reattribute_common_pot_credits(UUID, NUMERIC, UUID) TO service_role;
