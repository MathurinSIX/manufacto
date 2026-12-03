export type SquareProductKind = "subscription" | "credit_pack" | "discovery";

/** Max units of the single-credit product per checkout (Square cart). */
export const MAX_CREDIT_UNIT_QUANTITY = 5;

export function clampCreditUnitQuantity(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }

  return Math.min(
    MAX_CREDIT_UNIT_QUANTITY,
    Math.max(1, Math.trunc(value)),
  );
}

export type SquareProduct = {
  id: string;
  kind: SquareProductKind;
  name: string;
  description: string;
  amountCents: number;
  credits: number;
  /**
   * For `discovery` packs only: the number of consecutive reservation hours
   * the pack includes. `credits` represents the number of credits granted to
   * the buyer (e.g. 6 credits for 2h of menuiserie en autonomie encadrée at
   * 3 credits/hour), which is NOT the same as the reservation duration.
   */
  discoveryHours?: number;
  catalogObjectId?: string | null;
  catalogLabel?: string | null;
};

export function isUnitCreditPack(product: Pick<SquareProduct, "kind" | "credits">) {
  return product.kind === "credit_pack" && product.credits === 1;
}

/** Fixed packs sold on the account and tarifs pages. Gift cards can use any amount. */
export const PURCHASE_CREDIT_PACK_IDS = [
  "credits-1",
  "credits-6",
  "credits-12",
  "credits-20",
] as const;

export function isPurchaseCreditPack(product: Pick<SquareProduct, "kind" | "id">) {
  return (
    product.kind === "credit_pack" &&
    (PURCHASE_CREDIT_PACK_IDS as readonly string[]).includes(product.id)
  );
}

export const DEFAULT_SQUARE_PRODUCTS = [
  {
    id: "formule-01",
    kind: "subscription",
    name: "Abonnement 01",
    description: "20 crédits / mois.",
    amountCents: 9000,
    credits: 20,
  },
  {
    id: "formule-02",
    kind: "subscription",
    name: "Abonnement 02",
    description: "40 crédits / mois.",
    amountCents: 17000,
    credits: 40,
  },
  {
    id: "formule-03",
    kind: "subscription",
    name: "Abonnement 03",
    description: "60 crédits / mois.",
    amountCents: 24000,
    credits: 60,
  },
  {
    id: "credits-1",
    kind: "credit_pack",
    name: "1 crédit",
    description: "1 crédit à 8€. Jusqu’à 5 crédits par achat.",
    amountCents: 800,
    credits: 1,
  },
  {
    id: "credits-6",
    kind: "credit_pack",
    name: "Pack de crédit 01",
    description: "Pack de 6 crédits.",
    amountCents: 3600,
    credits: 6,
  },
  {
    id: "credits-10",
    kind: "credit_pack",
    name: "Pack de 9 crédits",
    description: "Pack de 9 crédits (50€, 5,50 € / crédit).",
    amountCents: 5000,
    credits: 9,
  },
  {
    id: "credits-12",
    kind: "credit_pack",
    name: "Pack de crédit 02",
    description: "Pack de 12 crédits (66€, 5,50 € / crédit).",
    amountCents: 6600,
    credits: 12,
  },
  {
    id: "credits-60",
    kind: "credit_pack",
    name: "Pack de 10 crédits",
    description: "Pack de 10 crédits (60€, 5,50 € / crédit).",
    amountCents: 6000,
    credits: 10,
  },
  {
    id: "credits-80",
    kind: "credit_pack",
    name: "Pack de 14 crédits",
    description: "Pack de 14 crédits (80€, 5,50 € / crédit).",
    amountCents: 8000,
    credits: 14,
  },
  {
    id: "credits-20",
    kind: "credit_pack",
    name: "Pack de crédit 03",
    description: "Pack de 20 crédits (100€, 5 € / crédit).",
    amountCents: 10000,
    credits: 20,
  },
  {
    id: "decouverte-couture",
    kind: "discovery",
    name: "Pack découverte couture",
    description:
      "2h de couture en autonomie encadrée, si vous voulez venir une première fois pour tester et découvrir l'atelier, sans vous engager.",
    amountCents: 1500,
    credits: 2,
    discoveryHours: 2,
  },
  {
    id: "decouverte-menuiserie",
    kind: "discovery",
    name: "Pack découverte menuiserie",
    description:
      "2h de menuiserie en autonomie encadrée, si vous voulez venir une première fois pour tester et découvrir l'atelier, sans vous engager.",
    amountCents: 3000,
    credits: 6,
    discoveryHours: 2,
  },
  {
    id: "decouverte-ceramique",
    kind: "discovery",
    name: "Pack découverte céramique",
    description:
      "2h de céramique en autonomie encadrée, si vous voulez venir une première fois pour tester et découvrir l'atelier, sans vous engager.",
    amountCents: 3000,
    credits: 6,
    discoveryHours: 2,
  },
] satisfies SquareProduct[];

/** @deprecated Use loadSquareProducts / getSquareProduct from load-products.ts */
export const squareProducts = DEFAULT_SQUARE_PRODUCTS;

export function getSquareProductFromDefaults(productId: string) {
  return DEFAULT_SQUARE_PRODUCTS.find((product) => product.id === productId) ?? null;
}

