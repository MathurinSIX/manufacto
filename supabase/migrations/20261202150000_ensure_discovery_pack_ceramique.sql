INSERT INTO activity (
  name,
  type,
  nb_credits,
  price,
  description,
  square_product_id,
  level,
  audience,
  discipline
)
SELECT
  'Pack découverte céramique',
  'pack_decouverte',
  NULL,
  30,
  '2h de céramique en autonomie encadrée, pour venir une première fois tester et découvrir l''atelier sans vous engager.',
  'decouverte-ceramique',
  'Découverte',
  'Débutant',
  'ceramique'
WHERE NOT EXISTS (
  SELECT 1
  FROM activity
  WHERE deleted_at IS NULL
    AND (
      square_product_id = 'decouverte-ceramique'
      OR name = 'Pack découverte céramique'
    )
);

UPDATE activity
SET
  type = 'pack_decouverte',
  discipline = 'ceramique'
WHERE deleted_at IS NULL
  AND (
    name = 'Pack découverte céramique'
    OR square_product_id = 'decouverte-ceramique'
  );