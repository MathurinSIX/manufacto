import { loadRemainingCreditBuckets } from "@/lib/credit-expiry";
import { loadEmailTemplate } from "@/lib/email/load-email-template";
import { renderTemplate } from "@/lib/email/render-template";
import { sendEmail } from "@/lib/email/resend";
import {
  addParisCalendarDays,
  addParisCalendarMonths,
  formatParisDate,
  parseParisDateTime,
} from "@/lib/paris-time";
import { getAdminClient } from "@/lib/square/server";
import { syncAllDueSubscriptionCredits } from "@/lib/user-subscription";

const PAGE_SIZE = 1000;

type ReminderCandidate = {
  userId: string;
  expiryDates: string[];
};

function getUserDisplayName(user?: {
  email?: string;
  user_metadata?: {
    first_name?: string;
    last_name?: string;
  };
}) {
  const firstName = user?.user_metadata?.first_name?.trim();
  const lastName = user?.user_metadata?.last_name?.trim();

  if (firstName && lastName) {
    return `${firstName} ${lastName}`;
  }

  return firstName || lastName || user?.email || "Participant";
}

function isOneMonthBeforeExpiry(todayParis: string, expiryDate: string) {
  return addParisCalendarMonths(expiryDate, -1) === todayParis;
}

async function fetchUserIdsWithUpcomingExpiry(
  now: Date,
  horizonEndIso: string,
) {
  const supabase = getAdminClient();
  const userIds = new Set<string>();
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from("credit")
      .select("user_id")
      .not("expires_at", "is", null)
      .gt("expires_at", now.toISOString())
      .lte("expires_at", horizonEndIso)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      return { userIds: [] as string[], error: error.message };
    }

    const rows = data ?? [];
    for (const row of rows) {
      if (row.user_id) userIds.add(row.user_id);
    }

    if (rows.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  return { userIds: [...userIds], error: null };
}

async function loadSentExpiryDates(userId: string) {
  const supabase = getAdminClient();
  const { data, error } = await supabase
    .from("credit_expiry_reminder_log")
    .select("expiry_date")
    .eq("user_id", userId);

  if (error) {
    return { dates: new Set<string>(), error: error.message };
  }

  return {
    dates: new Set(
      (data ?? [])
        .map((row) => row.expiry_date)
        .filter((value): value is string => Boolean(value)),
    ),
    error: null,
  };
}

export async function listCreditExpiryReminderCandidates(
  now = new Date(),
): Promise<{ candidates: ReminderCandidate[]; error: string | null }> {
  const supabase = getAdminClient();
  const syncResult = await syncAllDueSubscriptionCredits(supabase);
  if (syncResult.error) {
    return { candidates: [], error: syncResult.error };
  }

  const todayParis = formatParisDate(now);
  const horizonDate = addParisCalendarDays(
    addParisCalendarMonths(todayParis, 1),
    3,
  );
  const horizonEndIso = parseParisDateTime(
    addParisCalendarDays(horizonDate, 1),
    "00:00",
  ).toISOString();

  const { userIds, error } = await fetchUserIdsWithUpcomingExpiry(
    now,
    horizonEndIso,
  );
  if (error) {
    return { candidates: [], error };
  }

  const candidates: ReminderCandidate[] = [];

  for (const userId of userIds) {
    const buckets = await loadRemainingCreditBuckets(supabase, userId);
    const expiryDates = [
      ...new Set(
        buckets
          .filter((bucket) => bucket.expiresAt && bucket.remaining > 0)
          .map((bucket) => formatParisDate(new Date(bucket.expiresAt as string)))
          .filter((expiryDate) => isOneMonthBeforeExpiry(todayParis, expiryDate)),
      ),
    ].sort();

    if (!expiryDates.length) continue;

    const sent = await loadSentExpiryDates(userId);
    if (sent.error) {
      return { candidates: [], error: sent.error };
    }

    const pendingDates = expiryDates.filter((expiryDate) => !sent.dates.has(expiryDate));
    if (!pendingDates.length) continue;

    candidates.push({ userId, expiryDates: pendingDates });
  }

  return { candidates, error: null };
}

async function logReminderSent(userId: string, expiryDates: string[]) {
  const supabase = getAdminClient();
  const { error } = await supabase.from("credit_expiry_reminder_log").insert(
    expiryDates.map((expiryDate) => ({
      user_id: userId,
      expiry_date: expiryDate,
    })),
  );

  if (error && error.code !== "23505") {
    console.error("Error logging credit expiry reminder:", error);
  }
}

export async function sendCreditExpiryReminders(now = new Date()) {
  const { candidates, error } = await listCreditExpiryReminderCandidates(now);
  if (error) {
    return { sent: 0, skipped: 0, errors: [error] };
  }

  const supabase = getAdminClient();
  const template = await loadEmailTemplate("credit_expiry_reminder");
  let sent = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const candidate of candidates) {
    const { data: authData, error: authError } = await supabase.auth.admin.getUserById(
      candidate.userId,
    );

    if (authError || !authData.user?.email) {
      errors.push(`${candidate.userId}: User email not found`);
      continue;
    }

    const rendered = renderTemplate(template, {
      user_name: getUserDisplayName(authData.user),
    });
    const result = await sendEmail({
      to: authData.user.email.trim().toLowerCase(),
      subject: rendered.subject,
      html: rendered.html,
    });

    if (!result.ok) {
      errors.push(`${candidate.userId}: ${result.error}`);
      continue;
    }

    await logReminderSent(candidate.userId, candidate.expiryDates);
    sent += 1;
  }

  skipped = Math.max(0, candidates.length - sent - errors.length);
  return { sent, skipped, errors };
}
