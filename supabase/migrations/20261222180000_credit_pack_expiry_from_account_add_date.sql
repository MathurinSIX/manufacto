-- Pack credits expire one year after they are added to the account,
-- not from the Square purchase timestamp.

UPDATE credit
SET expires_at = (
  (
    ((created_at AT TIME ZONE 'Europe/Paris')::date + INTERVAL '1 year')::timestamp
    + TIME '23:59'
  ) AT TIME ZONE 'Europe/Paris'
)
WHERE amount > 0
  AND (
    payment_type = 'square:credit_pack'
    OR payment_type LIKE 'square:credit_pack:%'
    OR payment_type LIKE 'square:discovery:%'
  );
