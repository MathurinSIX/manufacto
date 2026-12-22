import type { SupabaseClient } from "@supabase/supabase-js";

import { expireDueCredits } from "@/lib/credit-expiry";
import {
  addParisCalendarMonths,
  formatParisDate,
  parisAnniversaryDate,
  parseParisDateTime,
} from "@/lib/paris-time";

export type UserSubscription = {
  user_id: string;
  is_active: boolean;
  start_date: string | null;
  monthly_credits: number;
  deactivated_at: string | null;
  credits_usable_until: string | null;
  updated_at: string;
};

function toAmount(value: number | string | null | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return parseFloat(value) || 0;
  return 0;
}

export function defaultCreditsUsableUntil(fromDate = formatParisDate(new Date())): string {
  return addParisCalendarMonths(fromDate, 1);
}

export function subscriptionGrantPaymentType(userId: string, periodDate: string) {
  return `subscription:${userId}:${periodDate}`;
}

export async function loadUserSubscription(
  supabase: SupabaseClient,
  userId: string,
): Promise<UserSubscription | null> {
  const { data, error } = await supabase
    .from("user_subscription")
    .select(
      "user_id, is_active, start_date, monthly_credits, deactivated_at, credits_usable_until, updated_at",
    )
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    console.error("Error loading user subscription:", error);
    return null;
  }

  if (!data) return null;

  return {
    ...data,
    monthly_credits: toAmount(data.monthly_credits),
  };
}

function listDuePeriodDates(startDate: string, today: string): string[] {
  const periods: string[] = [];
  const [startYear, startMonth] = startDate.split("-").map(Number);
  const [todayYear, todayMonth] = today.split("-").map(Number);

  let year = startYear;
  let month = startMonth;

  while (year < todayYear || (year === todayYear && month <= todayMonth)) {
    const periodDate = parisAnniversaryDate(startDate, year, month);
    if (periodDate >= startDate && periodDate <= today) {
      periods.push(periodDate);
    }
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }

  return periods;
}

async function grantDueSubscriptionCredits(
  supabase: SupabaseClient,
  subscription: UserSubscription,
  today: string,
) {
  if (!subscription.is_active || !subscription.start_date) {
    return;
  }
  if (subscription.monthly_credits <= 0) {
    return;
  }

  const periods = listDuePeriodDates(subscription.start_date, today);
  if (periods.length === 0) return;

  const { data: existing, error: existingError } = await supabase
    .from("subscription_credit_grant")
    .select("period_date")
    .eq("user_id", subscription.user_id)
    .in("period_date", periods);

  if (existingError) {
    console.error("Error loading subscription grants:", existingError);
    return;
  }

  const granted = new Set((existing ?? []).map((row) => row.period_date));

  for (const periodDate of periods) {
    if (granted.has(periodDate)) continue;

    const paymentType = subscriptionGrantPaymentType(subscription.user_id, periodDate);
    const { data: credit, error: creditError } = await supabase
      .from("credit")
      .insert({
        user_id: subscription.user_id,
        amount: subscription.monthly_credits,
        payment_type: paymentType,
      })
      .select("id")
      .maybeSingle();

    if (creditError) {
      if (creditError.code === "23505") {
        continue;
      }
      console.error("Error granting subscription credits:", creditError);
      continue;
    }

    const { error: grantError } = await supabase.from("subscription_credit_grant").insert({
      user_id: subscription.user_id,
      period_date: periodDate,
      credits: subscription.monthly_credits,
      credit_id: credit?.id ?? null,
    });

    if (grantError && grantError.code !== "23505") {
      console.error("Error recording subscription grant:", grantError);
    }
  }
}

export async function syncUserSubscriptionCredits(
  supabase: SupabaseClient,
  userId: string,
) {
  const subscription = await loadUserSubscription(supabase, userId);
  const today = formatParisDate(new Date());

  if (subscription) {
    await grantDueSubscriptionCredits(supabase, subscription, today);
  }

  await expireDueCredits(supabase, userId);
}

export async function syncAllDueSubscriptionCredits(supabase: SupabaseClient) {
  const today = formatParisDate(new Date());
  const nowIso = new Date().toISOString();

  const { data: subscriptions, error } = await supabase
    .from("user_subscription")
    .select("user_id, is_active, credits_usable_until");

  if (error) {
    return { error: error.message, synced: 0 };
  }

  const userIds = new Set<string>();
  for (const row of subscriptions ?? []) {
    if (row.is_active) {
      userIds.add(row.user_id);
    }
    if (row.credits_usable_until && row.credits_usable_until <= today) {
      userIds.add(row.user_id);
    }
  }

  const { data: expiringCredits, error: expiringError } = await supabase
    .from("credit")
    .select("user_id")
    .not("expires_at", "is", null)
    .lte("expires_at", nowIso);

  if (expiringError) {
    return { error: expiringError.message, synced: 0 };
  }

  for (const row of expiringCredits ?? []) {
    if (row.user_id) userIds.add(row.user_id);
  }

  const { data: unstampedPacks, error: unstampedError } = await supabase
    .from("credit")
    .select("user_id, payment_type")
    .is("expires_at", null)
    .gt("amount", 0);

  if (unstampedError) {
    return { error: unstampedError.message, synced: 0 };
  }

  for (const row of unstampedPacks ?? []) {
    const paymentType = row.payment_type ?? "";
    if (
      row.user_id &&
      (paymentType === "square:credit_pack" ||
        paymentType.startsWith("square:credit_pack:") ||
        paymentType.startsWith("square:discovery:"))
    ) {
      userIds.add(row.user_id);
    }
  }

  for (const userId of userIds) {
    await syncUserSubscriptionCredits(supabase, userId);
  }

  return { error: null, synced: userIds.size };
}

export async function stampSubscriptionCreditExpiry(
  supabase: SupabaseClient,
  userId: string,
  creditsUsableUntil: string | null,
) {
  const expiresAt = creditsUsableUntil
    ? parseParisDateTime(creditsUsableUntil, "23:59").toISOString()
    : null;

  const { data: grants, error } = await supabase
    .from("subscription_credit_grant")
    .select("credit_id")
    .eq("user_id", userId);

  if (error) {
    return error.message;
  }

  const creditIds = (grants ?? [])
    .map((row) => row.credit_id)
    .filter((id): id is string => Boolean(id));

  if (creditIds.length === 0) {
    return null;
  }

  const { error: updateError } = await supabase
    .from("credit")
    .update({ expires_at: expiresAt })
    .in("id", creditIds);

  return updateError?.message ?? null;
}
