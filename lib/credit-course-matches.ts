export type CreditCourseExample = {
  activityId: string;
  name: string;
  credits: number;
  /** Course price in euros (tarif affiché), when available. */
  priceEuros: number | null;
  nextSessionStart: string | null;
  imageUrl: string;
};

export type PracticeCreditRate = {
  id: string;
  type: "autonomie" | "autonomie_encadree";
  name: string;
  creditsPerHour: number;
};

export function practiceHoursLabel(credits: number, creditsPerHour: number) {
  if (creditsPerHour <= 0 || credits <= 0) return null;
  const hours = Math.floor((credits / creditsPerHour) * 2) / 2;
  if (hours < 0.5) return null;
  const formatted = Number.isInteger(hours)
    ? String(hours)
    : hours.toLocaleString("fr-FR", { maximumFractionDigits: 1 });
  return `${formatted} h`;
}

function sortCourseExamples(
  left: CreditCourseExample,
  right: CreditCourseExample,
  preferHigherCredits: boolean,
) {
  const creditDiff = preferHigherCredits
    ? right.credits - left.credits
    : left.credits - right.credits;
  if (creditDiff !== 0) return creditDiff;
  if (left.nextSessionStart && right.nextSessionStart) {
    return left.nextSessionStart.localeCompare(right.nextSessionStart);
  }
  if (left.nextSessionStart) return -1;
  if (right.nextSessionStart) return 1;
  return left.name.localeCompare(right.name, "fr");
}

export function examplesForCredits(
  examples: CreditCourseExample[],
  credits: number,
  limit = 3,
) {
  return examples
    .filter((example) => example.credits <= credits)
    .sort((left, right) => sortCourseExamples(left, right, true))
    .slice(0, limit);
}

/** Lower fixed pack amount (€) strictly below `customEuros`, among offered tiers. */
export function giftTierBelowCustomEuros(
  tierAmountsEuros: number[],
  customEuros: number,
) {
  const sorted = [...new Set(tierAmountsEuros)].sort((left, right) => left - right);
  let below = sorted[0] ?? 0;
  for (const amount of sorted) {
    if (amount < customEuros) {
      below = amount;
    } else {
      break;
    }
  }
  return below;
}

/** Courses whose tarif is between the lower gift tier and the custom amount (inclusive). */
export function examplesForCustomEuroRange(
  examples: CreditCourseExample[],
  minEuros: number,
  maxEuros: number,
  limit = 3,
) {
  return examples
    .filter(
      (example) =>
        example.priceEuros != null &&
        example.priceEuros >= minEuros &&
        example.priceEuros <= maxEuros,
    )
    .sort((left, right) => sortCourseExamples(left, right, true))
    .slice(0, limit);
}
