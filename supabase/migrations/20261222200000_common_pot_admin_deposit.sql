-- Admin deposits into the common pot, independent of user credit expirations.

CREATE TABLE IF NOT EXISTS credit_common_pot_deposit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  amount NUMERIC NOT NULL CHECK (amount > 0),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_credit_common_pot_deposit_created_at
  ON credit_common_pot_deposit (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_credit_common_pot_deposit_created_by
  ON credit_common_pot_deposit (created_by);

ALTER TABLE credit_common_pot_deposit ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON credit_common_pot_deposit TO authenticated;
GRANT ALL ON credit_common_pot_deposit TO service_role;

DROP POLICY IF EXISTS "Admins can view common pot deposits" ON credit_common_pot_deposit;
CREATE POLICY "Admins can view common pot deposits"
  ON credit_common_pot_deposit FOR SELECT
  TO authenticated
  USING (((SELECT auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin');

CREATE OR REPLACE FUNCTION public.add_common_pot_credits(
  p_amount NUMERIC,
  p_admin_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_deposit_id UUID;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Le nombre de crédits doit être supérieur à 0';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('credit_common_pot'));

  INSERT INTO credit_common_pot_deposit (amount, created_by)
  VALUES (p_amount, p_admin_id)
  RETURNING id INTO v_deposit_id;

  RETURN v_deposit_id;
END;
$$;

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
    + COALESCE((SELECT SUM(amount) FROM credit_common_pot_deposit), 0)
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

REVOKE ALL ON FUNCTION public.add_common_pot_credits(NUMERIC, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.add_common_pot_credits(NUMERIC, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.reattribute_common_pot_credits(UUID, NUMERIC, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reattribute_common_pot_credits(UUID, NUMERIC, UUID) TO service_role;
