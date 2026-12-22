import type { SupabaseClient } from "@supabase/supabase-js";

import {
  addParisCalendarMonths,
  formatParisDate,
  parseParisDateTime,
} from "@/lib/paris-time";

type CreditLedgerRow = {
  id: string;
  amount: number | string | null;
  expires_at: string | null;
  created_at: string;
  payment_type: string;
};

type CreditBucket = {
  id: string;
  remaining: number;
  expiresAt: string | null;
};

type Consumption = {
  bucketId: string;
  amount: number;
};

function toAmount(value: number | string | null | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return parseFloat(value) || 0;
  return 0;
}

export function isCreditPackPaymentType(paymentType: string | null | undefined) {
  if (!paymentType) return false;
  return (
    paymentType === "square:credit_pack" ||
    paymentType.startsWith("square:credit_pack:") ||
    paymentType.startsWith("square:discovery:")
  );
}

export function creditPackExpiresAt(addedAt: Date | string = new Date()): string {
  const addedDate = formatParisDate(
    typeof addedAt === "string" ? new Date(addedAt) : addedAt,
  );
  const expiryDate = addParisCalendarMonths(addedDate, 12);
  return parseParisDateTime(expiryDate, "23:59").toISOString();
}

export async function stampCreditPackExpiryFromLedger(
  supabase: SupabaseClient,
  credit: { id: string; created_at: string; payment_type: string },
) {
  if (!isCreditPackPaymentType(credit.payment_type)) {
    return null;
  }

  const { error } = await supabase
    .from("credit")
    .update({ expires_at: creditPackExpiresAt(credit.created_at) })
    .eq("id", credit.id);

  return error?.message ?? null;
}

function expirySourceCreditId(paymentType: string): string | null {
  const prefixes = [
    "subscription_expiry:",
    "credit_expiry:",
    "credit_common_pot:",
  ];
  for (const prefix of prefixes) {
    if (!paymentType.startsWith(prefix)) continue;
    const rest = paymentType.slice(prefix.length);
    const creditId = rest.split(":")[0]?.trim();
    return creditId || null;
  }
  return null;
}

function isExpiryPaymentType(paymentType: string) {
  return expirySourceCreditId(paymentType) !== null;
}

export function expiredCreditPaymentType(
  creditId: string,
  sequence: number,
  toCommonPot: boolean,
) {
  const prefix = toCommonPot ? "credit_common_pot" : "credit_expiry";
  return `${prefix}:${creditId}:${sequence}`;
}

export function reconstructCreditBuckets(rows: CreditLedgerRow[]): CreditBucket[] {
  const buckets: CreditBucket[] = [];
  const bucketById = new Map<string, CreditBucket>();
  const consumptionLog: Consumption[] = [];

  const consumeFifo = (amount: number) => {
    let spend = amount;
    for (const bucket of buckets) {
      if (spend <= 0) break;
      if (bucket.remaining <= 0) continue;
      const taken = Math.min(bucket.remaining, spend);
      bucket.remaining -= taken;
      spend -= taken;
      consumptionLog.push({ bucketId: bucket.id, amount: taken });
    }
  };

  const restoreLifo = (amount: number) => {
    let refund = amount;
    while (refund > 0 && consumptionLog.length > 0) {
      const last = consumptionLog[consumptionLog.length - 1];
      const bucket = bucketById.get(last.bucketId);
      if (!bucket) {
        consumptionLog.pop();
        continue;
      }
      const restored = Math.min(last.amount, refund);
      bucket.remaining += restored;
      last.amount -= restored;
      refund -= restored;
      if (last.amount <= 0) {
        consumptionLog.pop();
      }
    }
  };

  for (const row of rows) {
    const amount = toAmount(row.amount);
    if (amount > 0) {
      if (row.payment_type === "cancellation") {
        restoreLifo(amount);
        continue;
      }
      const bucket = {
        id: row.id,
        remaining: amount,
        expiresAt: row.expires_at,
      };
      buckets.push(bucket);
      bucketById.set(bucket.id, bucket);
      continue;
    }

    if (amount >= 0) continue;

    const sourceCreditId = expirySourceCreditId(row.payment_type);
    if (sourceCreditId) {
      const bucket = bucketById.get(sourceCreditId);
      if (bucket) {
        bucket.remaining = Math.max(0, bucket.remaining + amount);
      }
      continue;
    }

    consumeFifo(-amount);
  }

  return buckets;
}

async function stampMissingPackExpiries(
  supabase: SupabaseClient,
  rows: CreditLedgerRow[],
) {
  const missing = rows.filter(
    (row) =>
      toAmount(row.amount) > 0 &&
      !row.expires_at &&
      isCreditPackPaymentType(row.payment_type),
  );

  for (const row of missing) {
    const expiresAt = creditPackExpiresAt(row.created_at);
    const { error } = await supabase
      .from("credit")
      .update({ expires_at: expiresAt })
      .eq("id", row.id)
      .is("expires_at", null);
    if (error) {
      console.error("Error stamping pack credit expiry:", error);
      continue;
    }
    row.expires_at = expiresAt;
  }
}

async function loadRefuseCommonPot(
  supabase: SupabaseClient,
  userId: string,
) {
  const { data, error } = await supabase
    .from("user_profile")
    .select("refuse_expired_credits_to_common_pot")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    console.error("Error loading common pot preference:", error);
    return false;
  }

  return Boolean(data?.refuse_expired_credits_to_common_pot);
}

export async function expireDueCredits(
  supabase: SupabaseClient,
  userId: string,
  nowIso = new Date().toISOString(),
) {
  const { data: credits, error } = await supabase
    .from("credit")
    .select("id, amount, expires_at, created_at, payment_type")
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });

  if (error) {
    console.error("Error loading credits for expiry:", error);
    return;
  }

  const rows = (credits ?? []) as CreditLedgerRow[];
  await stampMissingPackExpiries(supabase, rows);

  const buckets = reconstructCreditBuckets(rows);
  const nowMs = new Date(nowIso).getTime();
  const refuseCommonPot = await loadRefuseCommonPot(supabase, userId);
  const toCommonPot = !refuseCommonPot;

  const expiryCountByCredit = new Map<string, number>();
  for (const row of rows) {
    const sourceId = expirySourceCreditId(row.payment_type);
    if (!sourceId) continue;
    expiryCountByCredit.set(sourceId, (expiryCountByCredit.get(sourceId) ?? 0) + 1);
  }

  for (const bucket of buckets) {
    if (!bucket.expiresAt || bucket.remaining <= 0) continue;
    if (new Date(bucket.expiresAt).getTime() > nowMs) continue;

    const sequence = (expiryCountByCredit.get(bucket.id) ?? 0) + 1;
    const paymentType = expiredCreditPaymentType(
      bucket.id,
      sequence,
      toCommonPot,
    );
    const expiredAmount = bucket.remaining;

    const { data: ledgerRow, error: insertError } = await supabase
      .from("credit")
      .insert({
        user_id: userId,
        amount: -expiredAmount,
        payment_type: paymentType,
      })
      .select("id")
      .maybeSingle();

    if (insertError) {
      if (insertError.code !== "23505") {
        console.error("Error expiring credits:", insertError);
      }
      continue;
    }

    expiryCountByCredit.set(bucket.id, sequence);
    bucket.remaining = 0;

    if (!toCommonPot) continue;

    const { error: potError } = await supabase.from("credit_common_pot").insert({
      user_id: userId,
      source_credit_id: bucket.id,
      ledger_credit_id: ledgerRow?.id ?? null,
      amount: expiredAmount,
      expires_at: bucket.expiresAt,
    });

    if (potError && potError.code !== "23505") {
      console.error("Error recording common pot transfer:", potError);
    }
  }
}

export async function loadRemainingCreditBuckets(
  supabase: SupabaseClient,
  userId: string,
) {
  const { data: credits, error } = await supabase
    .from("credit")
    .select("id, amount, expires_at, created_at, payment_type")
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });

  if (error) {
    console.error("Error loading credits for remaining buckets:", error);
    return [];
  }

  const rows = (credits ?? []) as CreditLedgerRow[];
  await stampMissingPackExpiries(supabase, rows);
  return reconstructCreditBuckets(rows).filter((bucket) => bucket.remaining > 0);
}

export async function loadExpiredCreditsPotPreference(
  supabase: SupabaseClient,
  userId: string,
) {
  return loadRefuseCommonPot(supabase, userId);
}

export async function saveExpiredCreditsPotPreference(
  supabase: SupabaseClient,
  userId: string,
  refuse: boolean,
) {
  const { error } = await supabase.from("user_profile").upsert(
    {
      user_id: userId,
      refuse_expired_credits_to_common_pot: refuse,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );

  return error?.message ?? null;
}
