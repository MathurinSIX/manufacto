"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import {
  createClient as createAdminClient,
  type User,
} from "@supabase/supabase-js";
import { readdir } from "fs/promises";
import path from "path";
import { listSquareCatalogVariations } from "@/lib/square/catalog-api";
import {
  DEFAULT_SQUARE_PRODUCTS,
  type SquareProduct,
  type SquareProductKind,
} from "@/lib/square/products";
import {
  getSquareEnvironment,
  getSquareEnvironmentLabel,
} from "@/lib/square/environment";
import {
  inviteNewUserByEmail,
  isAlreadyExistsError,
  sendAccountAccessEmail,
} from "@/lib/auth/invite-user";
import { getPasswordSetupRedirectUrl } from "@/lib/auth-redirect";
import { syncSupabaseUserToSquare } from "@/lib/square/server";
import {
  addParisCalendarDays,
  formatParisDate,
  formatParisTime,
  getParisMondayDate,
  getParisWeekMonday,
  isSameParisDay,
  parseParisDateTime,
  shiftParisTimestampByWeeks,
} from "@/lib/paris-time";
import { getDefaultEmailTemplate } from "@/lib/email/default-templates";
import {
  EMAIL_TEMPLATE_KEYS,
  type EmailTemplateKey,
} from "@/lib/email/types";
import { loadEmailTemplate } from "@/lib/email/load-email-template";
import { resolveAccountUserId } from "@/lib/account-share";
import { getParticipantCount } from "@/lib/participant-count";
import { mirrorDiscoveryPackToEncadreeRegistration } from "@/lib/discovery-pack-mirror-encadree";
import {
  assertCeramiqueCourseEncadreeAvailable,
  cancelRegistrationsByIds,
  expandAdminCeramiqueLinkedCancellation,
  isCeramiqueCourseActivity,
  isCeramiqueCourseMirrorPayment,
  loadCeramiqueCourseRegistrationsForUserSession,
  mirrorCeramiqueCourseRegistrations,
  rollbackCeramiqueCourseBooking,
} from "@/lib/ceramique-course-mirror-encadree";
import { formatReservedMachineLabels } from "@/lib/workshop-machines";
import {
  defaultCreditsUsableUntil,
  loadUserSubscription,
  stampSubscriptionCreditExpiry,
  syncAllDueSubscriptionCredits,
  syncUserSubscriptionCredits,
} from "@/lib/user-subscription";
const ASSET_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const ACTIVITY_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const PRACTICE_ACTIVITY_TYPES = new Set([
  "autonomie",
  "autonomie_encadree",
  "accompagnement",
  "cuisson",
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getSiteUrl() {
  if (process.env.NEXT_PUBLIC_SITE_URL) {
    return process.env.NEXT_PUBLIC_SITE_URL.replace(/\/$/, "");
  }

  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }

  return "http://localhost:3000";
}

type FrontendAssetImage = {
  path: string;
  label: string;
};

// Create admin client for admin operations
function getAdminClient() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL) {
    throw new Error("NEXT_PUBLIC_SUPABASE_URL is not set");
  }
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    }
  );
}

const AUTH_USERS_PAGE_SIZE = 1000;
const SUPABASE_PAGE_SIZE = 1000;
const SUPABASE_IN_CHUNK_SIZE = 200;

async function fetchAllSupabaseRows<T>(
  fetchPage: (range: { from: number; to: number }) => Promise<{
    data: T[] | null;
    error: { message: string } | null;
  }>,
): Promise<{ data: T[]; error: string | null }> {
  const rows: T[] = [];
  let from = 0;

  while (true) {
    const to = from + SUPABASE_PAGE_SIZE - 1;
    const { data, error } = await fetchPage({ from, to });

    if (error) {
      return { data: rows, error: error.message };
    }

    const page = data ?? [];
    rows.push(...page);

    if (page.length < SUPABASE_PAGE_SIZE) {
      break;
    }

    from += SUPABASE_PAGE_SIZE;
  }

  return { data: rows, error: null };
}

function chunkValues<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function toCreditAmount(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  const parsed = parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

type CreditLedgerRow = {
  user_id: string;
  amount: number | string | null;
};

/** Sum every credit ledger row. Paginated: PostgREST max_rows truncates a single query at 1000. */
async function loadCreditBalancesByUserId(
  adminClient: ReturnType<typeof getAdminClient>,
): Promise<{ balances: Record<string, number>; error: string | null }> {
  const { data: creditsData, error } = await fetchAllSupabaseRows<CreditLedgerRow>(
    async ({ from, to }) => {
      const { data, error: pageError } = await adminClient
        .from("credit")
        .select("user_id, amount")
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error: pageError };
    },
  );

  if (error) {
    return { balances: {}, error };
  }

  const balances: Record<string, number> = {};
  for (const credit of creditsData) {
    const userId = credit.user_id;
    if (!userId) continue;
    balances[userId] = (balances[userId] ?? 0) + toCreditAmount(credit.amount);
  }

  return { balances, error: null };
}

async function sumCreditsForUser(
  adminClient: ReturnType<typeof getAdminClient>,
  userId: string,
): Promise<{ total: number; error: string | null }> {
  const { data, error } = await fetchAllSupabaseRows<{ amount: number | string | null }>(
    async ({ from, to }) => {
      const { data: page, error: pageError } = await adminClient
        .from("credit")
        .select("amount")
        .eq("user_id", userId)
        .order("id", { ascending: true })
        .range(from, to);
      return { data: page, error: pageError };
    },
  );

  if (error) {
    return { total: 0, error };
  }

  const total = data.reduce(
    (sum, credit) => sum + toCreditAmount(credit.amount),
    0,
  );
  return { total, error: null };
}

/** Map partner logins to the owner's household credit balance used for booking. */
async function applySharedAccountCreditBalances(
  adminClient: ReturnType<typeof getAdminClient>,
  balances: Record<string, number>,
) {
  const { data: partners, error } = await fetchAllSupabaseRows<{
    owner_user_id: string;
    partner_user_id: string | null;
  }>(async ({ from, to }) => {
    const { data, error: pageError } = await adminClient
      .from("account_partner")
      .select("owner_user_id, partner_user_id")
      .eq("status", "active")
      .not("partner_user_id", "is", null)
      .order("owner_user_id", { ascending: true })
      .range(from, to);
    return { data, error: pageError };
  });

  if (error) {
    console.error("Error fetching account partners for credit balances:", error);
    return;
  }

  for (const partner of partners) {
    if (!partner.partner_user_id) continue;
    balances[partner.partner_user_id] = balances[partner.owner_user_id] ?? 0;
  }
}

type RegistrationVisitRow = {
  id: string;
  user_id: string;
  reserved_start_ts: string | null;
  session:
    | { start_ts: string }
    | { start_ts: string }[]
    | null;
};

async function loadLastWorkshopVisitAtByUserId(
  adminClient: ReturnType<typeof getAdminClient>,
) {
  const { data: registrations, error } = await fetchAllSupabaseRows<RegistrationVisitRow>(
    async ({ from, to }) => {
      const { data: page, error: pageError } = await adminClient
        .from("registration")
        .select("id, user_id, reserved_start_ts, session:session_id(start_ts)")
        .order("id", { ascending: true })
        .range(from, to);
      return { data: page, error: pageError };
    },
  );

  if (error) {
    return { lastByUserId: {} as Record<string, string>, error };
  }

  const registrationIds = registrations.map((row) => row.id);
  const statuses: Array<{
    registration_id: string;
    status: string;
    created_at: string;
  }> = [];

  for (const idChunk of chunkValues(registrationIds, SUPABASE_IN_CHUNK_SIZE)) {
    const { data: statusChunk, error: statusesError } = await adminClient
      .from("registration_status")
      .select("registration_id, status, created_at")
      .in("registration_id", idChunk)
      .order("created_at", { ascending: false });

    if (statusesError) {
      return { lastByUserId: {}, error: statusesError.message };
    }

    statuses.push(...(statusChunk ?? []));
  }

  const activeRegistrationIds = getActiveRegistrationIds(registrationIds, statuses);
  const nowMs = Date.now();
  const lastByUserId: Record<string, string> = {};

  for (const registration of registrations) {
    if (!registration.user_id || !activeRegistrationIds.has(registration.id)) {
      continue;
    }

    const session = Array.isArray(registration.session)
      ? registration.session[0]
      : registration.session;
    const visitTs = registration.reserved_start_ts ?? session?.start_ts;
    if (!visitTs) continue;

    const visitMs = new Date(visitTs).getTime();
    if (!Number.isFinite(visitMs) || visitMs > nowMs) {
      continue;
    }

    const previous = lastByUserId[registration.user_id];
    if (!previous || visitTs > previous) {
      lastByUserId[registration.user_id] = visitTs;
    }
  }

  return { lastByUserId, error: null };
}

async function applySharedAccountLastVisits(
  adminClient: ReturnType<typeof getAdminClient>,
  lastByUserId: Record<string, string>,
) {
  const { data: partners, error } = await fetchAllSupabaseRows<{
    owner_user_id: string;
    partner_user_id: string | null;
  }>(async ({ from, to }) => {
    const { data, error: pageError } = await adminClient
      .from("account_partner")
      .select("owner_user_id, partner_user_id")
      .eq("status", "active")
      .not("partner_user_id", "is", null)
      .order("owner_user_id", { ascending: true })
      .range(from, to);
    return { data, error: pageError };
  });

  if (error) {
    console.error("Error fetching account partners for last visits:", error);
    return;
  }

  for (const partner of partners) {
    if (!partner.partner_user_id) continue;
    const ownerLast = lastByUserId[partner.owner_user_id];
    if (ownerLast) {
      lastByUserId[partner.partner_user_id] = ownerLast;
    }
  }
}

function formatRegisteredUserName(user?: {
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

  return firstName || lastName || user?.email || "Unknown";
}

function getActiveRegistrationIds(
  registrationIds: string[],
  statuses: Array<{
    registration_id: string;
    status: string;
    created_at: string;
  }>,
) {
  const activeRegistrationIds = new Set<string>();

  if (!statuses.length) {
    for (const id of registrationIds) {
      activeRegistrationIds.add(id);
    }
    return activeRegistrationIds;
  }

  const seenRegistrations = new Set<string>();
  for (const status of statuses) {
    if (!seenRegistrations.has(status.registration_id)) {
      seenRegistrations.add(status.registration_id);
      if (status.status !== "CANCELLED") {
        activeRegistrationIds.add(status.registration_id);
      }
    }
  }

  for (const id of registrationIds) {
    if (!seenRegistrations.has(id)) {
      activeRegistrationIds.add(id);
    }
  }

  return activeRegistrationIds;
}

async function listAllAuthUsers(adminClient: ReturnType<typeof getAdminClient>) {
  const allUsers: User[] = [];
  let page = 1;

  while (true) {
    const { data, error } = await adminClient.auth.admin.listUsers({
      page,
      perPage: AUTH_USERS_PAGE_SIZE,
    });

    if (error) {
      return { users: allUsers, error: error.message };
    }

    if (!data?.users) {
      break;
    }

    allUsers.push(...data.users);

    if (data.users.length < AUTH_USERS_PAGE_SIZE) {
      break;
    }

    page += 1;
  }

  return { users: allUsers, error: null };
}

async function listAssetImages(directory: string, publicPath: string): Promise<FrontendAssetImage[]> {
  let entries;

  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const nestedImages = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      const assetPath = `${publicPath}/${entry.name}`;

      if (entry.isDirectory()) {
        return listAssetImages(fullPath, assetPath);
      }

      if (entry.isFile() && ASSET_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        return [
          {
            path: assetPath,
            label: assetPath.replace(/^\/assets\//, ""),
          },
        ];
      }

      return [];
    })
  );

  return nestedImages.flat().sort((a, b) => a.label.localeCompare(b.label));
}

async function countAdminUsers(adminClient: ReturnType<typeof getAdminClient>) {
  const { users, error } = await listAllAuthUsers(adminClient);
  if (error) {
    return { error, count: 0 };
  }
  let count = 0;
  for (const u of users) {
    if (u.app_metadata?.role === "admin") count++;
  }
  return { count, error: null };
}

// Check if user is admin
async function checkAdmin() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  
  if (!user || user.app_metadata?.role !== "admin") {
    throw new Error("Unauthorized");
  }
  
  return user;
}

// Get visit activities, sessions, and public name/phone signups
export async function getVisitManagementData() {
  await checkAdmin();
  const supabase = await createClient();

  const { data: activities, error: activitiesError } = await supabase
    .from("activity")
    .select("id, name, nb_credits, type, price, description")
    .eq("type", "visite")
    .is("deleted_at", null)
    .order("name");

  if (activitiesError) {
    return {
      error: activitiesError.message,
      activities: [],
      sessions: [],
    };
  }

  const activityIds = activities?.map((activity) => activity.id) ?? [];

  if (!activityIds.length) {
    return {
      error: null,
      activities: [],
      sessions: [],
    };
  }

  const { data: sessions, error: sessionsError } = await supabase
    .from("session")
    .select("id, activity_id, start_ts, end_ts, max_registrations")
    .in("activity_id", activityIds)
    .gte("start_ts", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString())
    .order("start_ts", { ascending: true });

  if (sessionsError) {
    return {
      error: sessionsError.message,
      activities: activities ?? [],
      sessions: [],
    };
  }

  const sessionIds = sessions?.map((session) => session.id) ?? [];
  const { data: subscriptions, error: subscriptionsError } = sessionIds.length
    ? await supabase
        .from("public_session_subscription")
        .select("id, session_id, name, phone, created_at, participant_count")
        .in("session_id", sessionIds)
        .order("created_at", { ascending: true })
    : { data: [], error: null };

  if (subscriptionsError) {
    return {
      error: subscriptionsError.message,
      activities: activities ?? [],
      sessions: [],
    };
  }

  const activityById = new Map(
    (activities ?? []).map((activity) => [activity.id, activity]),
  );

  const sessionsWithSubscriptions = (sessions ?? []).map((session) => {
    const activity = activityById.get(session.activity_id);
    return {
      ...session,
      activity_name: activity?.name ?? "Visite de l'atelier",
      subscriptions:
        subscriptions?.filter(
          (subscription) => subscription.session_id === session.id,
        ) ?? [],
    };
  });

  return {
    error: null,
    activities: activities ?? [],
    sessions: sessionsWithSubscriptions,
  };
}

export async function deletePublicSessionSubscription(subscriptionId: string) {
  await checkAdmin();
  const adminClient = getAdminClient();

  const { error } = await adminClient
    .from("public_session_subscription")
    .delete()
    .eq("id", subscriptionId);

  if (error) {
    return { error: error.message };
  }

  revalidatePath("/admin");
  return { error: null };
}

export async function getNewsletterSubscriptions() {
  await checkAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("newsletter_subscription")
    .select(
      "id, name, email, wants_monthly_calendar, unsubscribe_token, unsubscribed_at, created_at",
    )
    .order("created_at", { ascending: false });

  if (error) {
    return { error: error.message, subscriptions: [] };
  }

  return { error: null, subscriptions: data ?? [] };
}

export async function getFrontendAssetImages() {
  await checkAdmin();

  const images = await listAssetImages(
    path.join(process.cwd(), "public", "assets"),
    "/assets"
  );

  return { error: null, images };
}

const ACTIVITY_IMAGES_BUCKET = "activity-images";

export async function uploadActivityImage(formData: FormData) {
  await checkAdmin();

  const file = formData.get("image");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Une image est requise", path: null };
  }

  if (!ACTIVITY_IMAGE_MIME_TYPES.has(file.type)) {
    return { error: "Le fichier doit être une image JPG, PNG, WebP ou GIF", path: null };
  }

  const extension = path.extname(file.name).toLowerCase() || ".jpg";
  if (!ASSET_IMAGE_EXTENSIONS.has(extension)) {
    return { error: "L'extension de l'image n'est pas supportée", path: null };
  }

  const safeBaseName =
    path
      .basename(file.name, extension)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") || "activity";
  const filename = `${Date.now()}-${safeBaseName}${extension}`;
  const storagePath = `activities/${filename}`;

  try {
    const adminClient = getAdminClient();
    const original = Buffer.from(await file.arrayBuffer());
    let body: Buffer = original;
    let contentType = file.type;
    let uploadPath = storagePath;
    try {
      const sharp = (await import("sharp")).default;
      const resized = await sharp(original, { failOn: "none" })
        .rotate()
        .resize({
          width: 1600,
          height: 1600,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: 78 })
        .toBuffer();
      body = Buffer.from(resized);
      contentType = "image/webp";
      uploadPath = storagePath.replace(/\.[a-z0-9]+$/i, ".webp");
    } catch (resizeError) {
      console.error("Activity image resize failed, uploading original:", resizeError);
    }

    const { error: uploadError } = await adminClient.storage
      .from(ACTIVITY_IMAGES_BUCKET)
      .upload(uploadPath, body, {
        contentType,
        upsert: false,
        cacheControl: "3600",
      });

    if (uploadError) {
      return { error: uploadError.message, path: null };
    }

    const {
      data: { publicUrl },
    } = adminClient.storage.from(ACTIVITY_IMAGES_BUCKET).getPublicUrl(uploadPath);

    return {
      error: null,
      path: publicUrl,
    };
  } catch (err) {
    console.error("Error uploading activity image:", err);
    return {
      error:
        err instanceof Error
          ? err.message
          : "L'image n'a pas pu être téléversée",
      path: null,
    };
  }
}

export async function unsubscribeNewsletterSubscription(subscriptionId: string) {
  await checkAdmin();
  const adminClient = getAdminClient();

  const { error } = await adminClient
    .from("newsletter_subscription")
    .update({ unsubscribed_at: new Date().toISOString() })
    .eq("id", subscriptionId);

  if (error) {
    return { error: error.message };
  }

  revalidatePath("/admin");
  return { error: null };
}

// Get all users
export async function getAllUsers() {
  const currentUser = await checkAdmin();
  const adminClient = getAdminClient();
  
  const { users: allUsers, error } = await listAllAuthUsers(adminClient);
  
  if (error) {
    console.error("Error fetching users:", error);
    return { error, users: [] };
  }
  
  await syncAllDueSubscriptionCredits(adminClient);

  // Paginate the full credit ledger — a single query is truncated at max_rows (1000),
  // which made most users appear with 0 credits in admin once the ledger grew.
  const { balances: creditsMap, error: creditsError } =
    await loadCreditBalancesByUserId(adminClient);

  if (creditsError) {
    console.error("Error fetching user credits:", creditsError);
  } else {
    await applySharedAccountCreditBalances(adminClient, creditsMap);
  }

  const { lastByUserId, error: lastVisitError } =
    await loadLastWorkshopVisitAtByUserId(adminClient);

  if (lastVisitError) {
    console.error("Error fetching last workshop visits:", lastVisitError);
  } else {
    await applySharedAccountLastVisits(adminClient, lastByUserId);
  }
  
  // Add credits to each user
  const usersWithCredits = allUsers.map(user => ({
    ...user,
    credits: creditsMap[user.id] || 0,
    lastVisitAt: lastByUserId[user.id] ?? null,
  }));
  
  return {
    users: usersWithCredits,
    currentUserId: currentUser.id,
    error: null,
  };
}

const EMAIL_ALREADY_USED =
  "Cette adresse e-mail est déjà utilisée par un autre compte.";

async function findEmailConflict(
  adminClient: ReturnType<typeof getAdminClient>,
  userId: string,
  email: string,
) {
  const { users, error } = await listAllAuthUsers(adminClient);
  if (error) {
    return "Impossible de vérifier si cette adresse e-mail est disponible.";
  }

  const taken = users.some(
    (user) =>
      user.id !== userId && (user.email ?? "").trim().toLowerCase() === email,
  );
  if (taken) {
    return EMAIL_ALREADY_USED;
  }

  const { data: partners, error: partnerError } = await adminClient
    .from("account_partner")
    .select("partner_user_id")
    .ilike("partner_email", email);

  if (partnerError) {
    return "Impossible de vérifier si cette adresse e-mail est disponible.";
  }

  const partnerTaken = partners?.some(
    (partner) => partner.partner_user_id && partner.partner_user_id !== userId,
  );
  if (partnerTaken) {
    return EMAIL_ALREADY_USED;
  }

  return null;
}

// Update a user profile
export async function updateUser(
  userId: string,
  data: {
    email: string;
    first_name?: string;
    last_name?: string;
  },
) {
  await checkAdmin();
  const adminClient = getAdminClient();

  const email = data.email.trim().toLowerCase();
  if (!email) {
    return { error: "L'email est requis", user: null };
  }

  const { data: existing, error: fetchError } =
    await adminClient.auth.admin.getUserById(userId);

  if (fetchError || !existing.user) {
    return {
      error: fetchError?.message ?? "Utilisateur introuvable",
      user: null,
    };
  }

  const user_metadata = {
    ...existing.user.user_metadata,
    first_name: data.first_name?.trim() || undefined,
    last_name: data.last_name?.trim() || undefined,
  };

  const emailChanged =
    email !== (existing.user.email ?? "").trim().toLowerCase();

  if (emailChanged) {
    const duplicateError = await findEmailConflict(adminClient, userId, email);
    if (duplicateError) {
      return { error: duplicateError, user: null };
    }
  }

  const { data: updated, error } = await adminClient.auth.admin.updateUserById(
    userId,
    {
      email,
      email_confirm: true,
      user_metadata,
    },
  );

  if (error) {
    console.error("Error updating user:", error);
    if (emailChanged) {
      const duplicateError = await findEmailConflict(adminClient, userId, email);
      if (duplicateError) {
        return { error: duplicateError, user: null };
      }
    }
    return { error: error.message, user: null };
  }

  if (emailChanged) {
    const { error: partnerError } = await adminClient
      .from("account_partner")
      .update({
        partner_email: email,
        updated_at: new Date().toISOString(),
      })
      .eq("partner_user_id", userId);

    if (partnerError) {
      console.error("Error updating partner email:", partnerError);
    }
  }

  try {
    await syncSupabaseUserToSquare({
      supabase: adminClient,
      userId,
    });
  } catch (squareError) {
    console.error("Error syncing Square customer after user update:", squareError);
  }

  revalidatePath("/admin");
  revalidatePath(`/admin/users/${userId}`);
  return { user: updated.user, error: null };
}

// Delete a user
export async function deleteUser(userId: string) {
  const currentUser = await checkAdmin();
  const adminClient = getAdminClient();

  if (currentUser.id === userId) {
    return { error: "Vous ne pouvez pas supprimer votre propre compte" };
  }

  const { data: target, error: fetchError } =
    await adminClient.auth.admin.getUserById(userId);

  if (fetchError || !target.user) {
    return { error: fetchError?.message ?? "Utilisateur introuvable" };
  }

  if (target.user.app_metadata?.role === "admin") {
    const { count: adminCount, error: countError } =
      await countAdminUsers(adminClient);

    if (countError) {
      return { error: countError };
    }

    if (adminCount <= 1) {
      return { error: "Impossible de supprimer le dernier administrateur" };
    }
  }

  const { error } = await adminClient.auth.admin.deleteUser(userId);

  if (error) {
    console.error("Error deleting user:", error);
    return { error: error.message };
  }

  revalidatePath("/admin");
  return { error: null };
}

// Add or remove credits for a user (positive amount adds, negative removes)
export async function adjustUserCredits(
  userId: string,
  amount: number,
  paymentType = "admin",
) {
  await checkAdmin();
  const adminClient = getAdminClient();
  // Credits live on the household owner id for linked partner logins.
  const accountUserId = await resolveAccountUserId(adminClient, userId);

  if (amount === 0 || Number.isNaN(amount)) {
    return { error: "Le montant doit être différent de 0", credit: null };
  }

  if (!paymentType) {
    return { error: "Le type de paiement est requis", credit: null };
  }

  if (amount < 0) {
    await syncUserSubscriptionCredits(adminClient, accountUserId);
    const { total: availableCredits, error: creditsError } =
      await sumCreditsForUser(adminClient, accountUserId);

    if (creditsError) {
      return {
        error: "Impossible de vérifier les crédits de l'utilisateur",
        credit: null,
      };
    }

    if (availableCredits + amount < 0) {
      return {
        error: `Crédits insuffisants. L'utilisateur a ${Math.round(availableCredits)} crédit${availableCredits !== 1 ? "s" : ""}.`,
        credit: null,
      };
    }
  }

  const { data, error } = await adminClient
    .from("credit")
    .insert({
      user_id: accountUserId,
      amount,
      payment_type: paymentType,
    })
    .select()
    .maybeSingle();

  if (error) {
    console.error("Error adjusting credits:", error);
    return { error: error.message, credit: null };
  }

  if (!data) {
    return { error: "Failed to adjust credits", credit: null };
  }

  revalidatePath("/admin");
  revalidatePath(`/admin/users/${userId}`);
  revalidatePath(`/admin/users/${accountUserId}`);
  return { credit: data, error: null };
}

/** @deprecated Use adjustUserCredits instead */
export async function addCreditToUser(userId: string, amount: number, paymentType?: string) {
  return adjustUserCredits(userId, amount, paymentType);
}

// Make a user admin
export async function makeUserAdmin(userId: string) {
  await checkAdmin();
  const adminClient = getAdminClient();

  const { data: existing, error: fetchError } =
    await adminClient.auth.admin.getUserById(userId);

  if (fetchError || !existing.user) {
    return {
      error: fetchError?.message ?? "Utilisateur introuvable",
      user: null,
    };
  }
  
  const { data, error } = await adminClient.auth.admin.updateUserById(
    userId,
    {
      app_metadata: {
        ...existing.user.app_metadata,
        role: "admin",
      },
    }
  );
  
  if (error) {
    console.error("Error making user admin:", error);
    return { error: error.message, user: null };
  }
  
  revalidatePath("/admin");
  return { user: data.user, error: null };
}

// Remove admin role from a user
export async function removeUserAdmin(userId: string) {
  await checkAdmin();
  const adminClient = getAdminClient();

  const { data: existing, error: fetchError } =
    await adminClient.auth.admin.getUserById(userId);

  if (fetchError || !existing.user) {
    return {
      error: fetchError?.message ?? "Utilisateur introuvable",
      user: null,
    };
  }
  
  const { data, error } = await adminClient.auth.admin.updateUserById(
    userId,
    {
      app_metadata: {
        ...existing.user.app_metadata,
        role: null,
      },
    }
  );
  
  if (error) {
    console.error("Error removing admin role:", error);
    return { error: error.message, user: null };
  }
  
  revalidatePath("/admin");
  return { user: data.user, error: null };
}

// Create a new user
export async function createUser(email: string, metadata?: { first_name?: string; last_name?: string }) {
  await checkAdmin();
  const adminClient = getAdminClient();
  const redirectTo = getPasswordSetupRedirectUrl(getSiteUrl());

  // inviteUserByEmail creates the account and sends the invitation email.
  // Do not call createUser first — the user would already exist and the invite
  // email would fail silently.
  const result = await inviteNewUserByEmail(adminClient, email, {
    data: metadata,
    redirectTo,
  });

  if (result.error) {
    console.error("Error inviting user:", result.error);
    if (isAlreadyExistsError(result.error)) {
      return {
        error: "Un compte avec cet e-mail existe déjà.",
        user: null,
      };
    }
    return { error: result.error, user: null };
  }

  if (result.user) {
    try {
      await syncSupabaseUserToSquare({
        supabase: adminClient,
        userId: result.user.id,
      });
    } catch (squareError) {
      console.error("Error creating Square customer for new user:", squareError);
    }
  }

  revalidatePath("/admin");
  return { user: result.user, error: null };
}

export async function resendUserInvitation(userId: string) {
  await checkAdmin();
  const adminClient = getAdminClient();

  const { data, error } = await adminClient.auth.admin.getUserById(userId);
  if (error || !data.user?.email) {
    return { error: error?.message ?? "Utilisateur introuvable" };
  }

  const result = await sendAccountAccessEmail(
    data.user.email,
    getPasswordSetupRedirectUrl(getSiteUrl()),
  );

  if (result.error) {
    return { error: result.error };
  }

  return { error: null };
}

// Get all activities with sessions
export async function getAllActivitiesWithSessions() {
  await checkAdmin();
  const supabase = await createClient();
  
  const { data: activities, error: activitiesError } = await supabase
    .from("activity")
    .select("id, name, nb_credits, type, discipline, square_product_id, deleted_at")
    .order("name");
  
  if (activitiesError) {
    return { error: activitiesError.message, activities: [] };
  }

  type SessionRow = {
    id: string;
    start_ts: string;
    end_ts: string;
    activity_id: string;
    max_registrations: number | null;
  };

  const {
    data: sessions,
    error: sessionsError,
  } = await fetchAllSupabaseRows<SessionRow>(async ({ from, to }) => {
    const { data, error } = await supabase
      .from("session")
      .select("id, start_ts, end_ts, activity_id, max_registrations")
      .order("start_ts")
      .range(from, to);

    return { data, error };
  });
  
  if (sessionsError) {
    return { error: sessionsError, activities: [] };
  }

  type RegistrationRow = {
    id: string;
    user_id: string;
    session_id: string | null;
    reserved_start_ts: string | null;
    reserved_end_ts: string | null;
    reserved_machines?: string[] | null;
    participant_count?: number | null;
    companion_first_names?: string[] | null;
    participant_names?: string[] | null;
  };

  const {
    data: registrations,
    error: registrationsError,
  } = await fetchAllSupabaseRows<RegistrationRow>(async ({ from, to }) => {
    const { data, error } = await supabase
      .from("registration")
      .select("id, user_id, session_id, reserved_start_ts, reserved_end_ts, reserved_machines, participant_count, companion_first_names, participant_names")
      .range(from, to);

    return { data, error };
  });
  
  if (registrationsError) {
    return { error: registrationsError, activities: [] };
  }

  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  const referencedSessionIds = [
    ...new Set(
      registrations
        .map((registration) => registration.session_id)
        .filter((sessionId): sessionId is string =>
          Boolean(sessionId && !sessionsById.has(sessionId)),
        ),
    ),
  ];

  if (referencedSessionIds.length > 0) {
    for (const sessionIdChunk of chunkValues(referencedSessionIds, SUPABASE_IN_CHUNK_SIZE)) {
      const { data: missingSessions, error: missingSessionsError } = await supabase
        .from("session")
        .select("id, start_ts, end_ts, activity_id, max_registrations")
        .in("id", sessionIdChunk);

      if (missingSessionsError) {
        return { error: missingSessionsError.message, activities: [] };
      }

      for (const session of missingSessions ?? []) {
        sessions.push(session);
        sessionsById.set(session.id, session);
      }
    }
  }

  const {
    data: publicSubscriptions,
    error: publicSubscriptionsError,
  } = await fetchAllSupabaseRows<{
    id: string;
    session_id: string;
    name: string;
    phone: string;
    created_at: string;
    participant_count?: number | null;
    companion_first_names?: string[] | null;
  }>(async ({ from, to }) => {
    const { data, error } = await supabase
      .from("public_session_subscription")
      .select("id, session_id, name, phone, created_at, participant_count, companion_first_names")
      .order("created_at", { ascending: true })
      .range(from, to);

    return { data, error };
  });

  if (publicSubscriptionsError) {
    return { error: publicSubscriptionsError, activities: [] };
  }
  
  const registrationIds = registrations.map((registration) => registration.id);
  const statuses: Array<{
    registration_id: string;
    status: string;
    created_at: string;
  }> = [];

  for (const registrationIdChunk of chunkValues(
    registrationIds,
    SUPABASE_IN_CHUNK_SIZE,
  )) {
    const { data: statusChunk, error: statusesError } = await supabase
      .from("registration_status")
      .select("registration_id, status, created_at")
      .in("registration_id", registrationIdChunk)
      .order("created_at", { ascending: false });

    if (statusesError) {
      return { error: statusesError.message, activities: [] };
    }

    statuses.push(...(statusChunk ?? []));
  }

  const activeRegistrationIds = getActiveRegistrationIds(
    registrationIds,
    statuses,
  );
  
  // Get user details for registrations
  const adminClient = getAdminClient();
  const { users: allUsers } = await listAllAuthUsers(adminClient);
  const usersMap = new Map(allUsers.map(u => [u.id, u] as [string, typeof u]));

  const courseActivityIds = (activities ?? [])
    .filter((activity) => activity.type === "cours")
    .map((activity) => activity.id);
  const interestCountByActivity = new Map<string, number>();
  if (courseActivityIds.length > 0) {
    const { data: interests, error: interestError } = await supabase
      .from("activity_interest")
      .select("activity_id")
      .in("activity_id", courseActivityIds);

    if (interestError) {
      console.error("Error fetching course interest counts:", interestError);
    } else {
      for (const row of interests ?? []) {
        interestCountByActivity.set(
          row.activity_id,
          (interestCountByActivity.get(row.activity_id) ?? 0) + 1,
        );
      }
    }
  }
  
  // Group sessions by activity and date
  const activitiesWithSessions = activities?.map(activity => {
    const activitySessions = sessions.filter(s => s.activity_id === activity.id);
    
    // Group by date
    const sessionsByDate: Record<string, typeof activitySessions> = {};
    activitySessions.forEach(session => {
      const dateKey = formatParisDate(new Date(session.start_ts));
      if (!sessionsByDate[dateKey]) {
        sessionsByDate[dateKey] = [];
      }
      sessionsByDate[dateKey].push(session);
    });
    
    // Add registrations to each session (only non-cancelled)
    const sessionsWithRegistrations = Object.entries(sessionsByDate).map(([date, dateSessions]) => {
      const sessionsWithRegs = dateSessions.map(session => {
        const sessionRegistrations = registrations.filter(r => 
          r.session_id === session.id && activeRegistrationIds.has(r.id)
        );
        const registeredUsers = sessionRegistrations.map(reg => {
          const user = usersMap.get(reg.user_id);
          const companionFirstNames = companionNamesFromRegistration(reg);
          const participantCount = Math.max(
            companionFirstNames.length + 1,
            Math.max(1, Number(reg.participant_count) || 1),
          );
          return {
            registrationId: reg.id,
            userId: reg.user_id,
            email: user?.email || "Unknown",
            name: formatRegisteredUserName(user),
            reservedStartTs: reg.reserved_start_ts,
            reservedEndTs: reg.reserved_end_ts,
            reservedMachineLabels: formatReservedMachineLabels(reg.reserved_machines),
            participantCount,
            companionFirstNames,
          };
        });
        const publicRegisteredUsers = publicSubscriptions
          .filter((subscription) => subscription.session_id === session.id)
          .map((subscription) => ({
            id: subscription.id,
            name: subscription.name,
            phone: subscription.phone,
            createdAt: subscription.created_at,
            participantCount: Math.max(1, Number(subscription.participant_count) || 1),
            companionFirstNames: Array.isArray(subscription.companion_first_names)
              ? (subscription.companion_first_names as string[]).filter(Boolean)
              : [],
          }));
        
        return {
          ...session,
          registeredUsers,
          publicRegisteredUsers,
          max_registrations: session.max_registrations ?? null,
          activity_name: activity.name,
          activity_type: activity.type,
          interestCount:
            activity.type === "cours"
              ? interestCountByActivity.get(activity.id) ?? 0
              : null,
        };
      });
      
      return {
        date,
        sessions: sessionsWithRegs,
      };
    });
    
    return {
      ...activity,
      sessionsByDate: sessionsWithRegistrations,
    };
  }).filter((activity) =>
    !activity.deleted_at ||
    activity.sessionsByDate.some((day) => day.sessions.length > 0),
  ) || [];
  
  return { activities: activitiesWithSessions, error: null };
}

export type TodayCourseSession = {
  id: string;
  date: string;
  start: string;
  end: string;
  activity_id: string;
  activity_name: string;
  activity_type: string | null;
  max_registrations: number | null;
  registrationCount: number;
  registeredUsers: Array<{
    name: string;
    email: string;
    isSameDayBooking: boolean;
    arrival: string;
    departure: string;
    reservedMachineLabels: string[];
  }>;
  publicRegisteredUsers: Array<{
    name: string;
    phone: string;
    isSameDayBooking: boolean;
  }>;
  interestCount: number | null;
};

export type TodayVisitor = {
  name: string;
  email?: string;
  phone?: string;
  activity_name: string;
  activity_type: string | null;
  arrival: string;
  departure: string;
  isSameDayBooking: boolean;
  source: "registration" | "public";
  reservedMachineLabels: string[];
  /** Total people on the booking (booker + companions). Omitted when 1. */
  participantCount?: number;
};

const TODAY_INCLUDED_ACTIVITY_TYPES = new Set([
  "cours",
  "autonomie",
  "autonomie_encadree",
  "accompagnement",
  "cuisson",
  "visite",
  "pack_decouverte",
]);

export async function getTodayCoursesWithSubscriptions(dateKey?: string) {
  await checkAdmin();
  const supabase = await createClient();

  const today = formatParisDate(new Date());
  const date =
    dateKey && /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey : today;
  const dayStart = parseParisDateTime(date, "00:00").toISOString();
  const dayEnd = parseParisDateTime(addParisCalendarDays(date, 1), "00:00").toISOString();

  const { data: activities, error: activitiesError } = await supabase
    .from("activity")
    .select("id, name, type")
    .in("type", [...TODAY_INCLUDED_ACTIVITY_TYPES])
    .is("deleted_at", null);

  if (activitiesError) {
    return {
      error: activitiesError.message,
      sessions: [] as TodayCourseSession[],
      visitors: [] as TodayVisitor[],
      date,
    };
  }

  const activitiesById = new Map(
    (activities ?? []).map((activity) => [
      activity.id,
      { name: activity.name, type: activity.type as string | null },
    ]),
  );
  const activityIds = [...activitiesById.keys()];

  if (activityIds.length === 0) {
    return {
      error: null,
      sessions: [] as TodayCourseSession[],
      visitors: [] as TodayVisitor[],
      date,
    };
  }

  const { data: sessions, error: sessionsError } = await supabase
    .from("session")
    .select("id, start_ts, end_ts, activity_id, max_registrations")
    .in("activity_id", activityIds)
    .gte("start_ts", dayStart)
    .lt("start_ts", dayEnd)
    .order("start_ts");

  if (sessionsError) {
    return {
      error: sessionsError.message,
      sessions: [] as TodayCourseSession[],
      visitors: [] as TodayVisitor[],
      date,
    };
  }

  if (!sessions?.length) {
    return {
      error: null,
      sessions: [] as TodayCourseSession[],
      visitors: [] as TodayVisitor[],
      date,
    };
  }

  const sessionIds = sessions.map((session) => session.id);

  const { data: registrations, error: registrationsError } = await supabase
    .from("registration")
    .select(
      "id, user_id, session_id, created_at, reserved_start_ts, reserved_end_ts, reserved_machines, participant_count",
    )
    .in("session_id", sessionIds);

  if (registrationsError) {
    return {
      error: registrationsError.message,
      sessions: [] as TodayCourseSession[],
      visitors: [] as TodayVisitor[],
      date,
    };
  }

  const registrationIds = (registrations ?? []).map((registration) => registration.id);
  const statuses: Array<{
    registration_id: string;
    status: string;
    created_at: string;
  }> = [];

  for (const registrationIdChunk of chunkValues(registrationIds, SUPABASE_IN_CHUNK_SIZE)) {
    const { data: statusChunk, error: statusesError } = await supabase
      .from("registration_status")
      .select("registration_id, status, created_at")
      .in("registration_id", registrationIdChunk)
      .order("created_at", { ascending: false });

    if (statusesError) {
      return {
        error: statusesError.message,
        sessions: [] as TodayCourseSession[],
        visitors: [] as TodayVisitor[],
        date,
      };
    }

    statuses.push(...(statusChunk ?? []));
  }

  const activeRegistrationIds = getActiveRegistrationIds(registrationIds, statuses);

  const { data: publicSubscriptions, error: publicSubscriptionsError } = await supabase
    .from("public_session_subscription")
    .select("id, session_id, name, phone, created_at, participant_count")
    .in("session_id", sessionIds);

  if (publicSubscriptionsError) {
    return {
      error: publicSubscriptionsError.message,
      sessions: [] as TodayCourseSession[],
      visitors: [] as TodayVisitor[],
      date,
    };
  }

  const adminClient = getAdminClient();
  const { users: allUsers } = await listAllAuthUsers(adminClient);
  const usersMap = new Map(allUsers.map((user) => [user.id, user] as const));

  const courseActivityIds = (activities ?? [])
    .filter((activity) => activity.type === "cours")
    .map((activity) => activity.id);
  const interestCountByActivity = new Map<string, number>();
  if (courseActivityIds.length > 0) {
    const { data: interests, error: interestError } = await supabase
      .from("activity_interest")
      .select("activity_id")
      .in("activity_id", courseActivityIds);

    if (interestError) {
      console.error("Error fetching course interest counts:", interestError);
    } else {
      for (const row of interests ?? []) {
        interestCountByActivity.set(
          row.activity_id,
          (interestCountByActivity.get(row.activity_id) ?? 0) + 1,
        );
      }
    }
  }

  const todaySessions: TodayCourseSession[] = [];
  const visitors: TodayVisitor[] = [];

  for (const session of sessions) {
    const activity = activitiesById.get(session.activity_id);
    if (!activity) continue;

    const sessionRegistrations = (registrations ?? []).filter(
      (registration) =>
        registration.session_id === session.id &&
        activeRegistrationIds.has(registration.id),
    );
    const sessionPublicSubscriptions = (publicSubscriptions ?? []).filter(
      (subscription) => subscription.session_id === session.id,
    );

    const registrationCount = sessionRegistrations.length + sessionPublicSubscriptions.length;
    if (registrationCount < 1) continue;

    const startDate = new Date(session.start_ts);
    const endDate = new Date(session.end_ts);
    const sessionStartLabel = formatParisTime(startDate);
    const sessionEndLabel = formatParisTime(endDate);

    const registeredUsers = sessionRegistrations.map((registration) => {
      const user = usersMap.get(registration.user_id);
      const arrivalTs = registration.reserved_start_ts ?? session.start_ts;
      const departureTs = registration.reserved_end_ts ?? session.end_ts;
      const isSameDayBooking = formatParisDate(new Date(registration.created_at)) === date;
      const name = formatRegisteredUserName(user);
      const email = user?.email ?? "";
      const arrival = formatParisTime(new Date(arrivalTs));
      const departure = formatParisTime(new Date(departureTs));
      const reservedMachineLabels = formatReservedMachineLabels(
        registration.reserved_machines,
      );
      const participantCount = getParticipantCount(registration);

      visitors.push({
        name,
        email: email || undefined,
        activity_name: activity.name,
        activity_type: activity.type,
        arrival,
        departure,
        isSameDayBooking,
        source: "registration",
        reservedMachineLabels,
        ...(participantCount > 1 ? { participantCount } : {}),
      });

      return {
        name,
        email,
        isSameDayBooking,
        arrival,
        departure,
        reservedMachineLabels,
      };
    });

    const publicRegisteredUsers = sessionPublicSubscriptions.map((subscription) => {
      const isSameDayBooking =
        formatParisDate(new Date(subscription.created_at)) === date;

      const participantCount = getParticipantCount(subscription);

      visitors.push({
        name: subscription.name,
        phone: subscription.phone,
        activity_name: activity.name,
        activity_type: activity.type,
        arrival: sessionStartLabel,
        departure: sessionEndLabel,
        isSameDayBooking,
        source: "public",
        reservedMachineLabels: [],
        ...(participantCount > 1 ? { participantCount } : {}),
      });

      return {
        name: subscription.name,
        phone: subscription.phone,
        isSameDayBooking,
      };
    });

    todaySessions.push({
      id: session.id,
      date,
      start: sessionStartLabel,
      end: sessionEndLabel,
      activity_id: session.activity_id,
      activity_name: activity.name,
      activity_type: activity.type,
      max_registrations: session.max_registrations,
      registrationCount,
      registeredUsers,
      publicRegisteredUsers,
      interestCount:
        activity.type === "cours"
          ? interestCountByActivity.get(session.activity_id) ?? 0
          : null,
    });
  }

  visitors.sort((left, right) => left.arrival.localeCompare(right.arrival));

  const dedupedVisitors = dedupeTodayVisitors(visitors);

  return { error: null, sessions: todaySessions, visitors: dedupedVisitors, date };
}

function dedupeTodayVisitors(visitors: TodayVisitor[]): TodayVisitor[] {
  const seen = new Set<string>();
  const deduped: TodayVisitor[] = [];

  for (const visitor of visitors) {
    const key = [
      visitor.name.trim().toLowerCase(),
      visitor.activity_name.trim().toLowerCase(),
      visitor.arrival,
      visitor.departure,
      (visitor.email ?? visitor.phone ?? "").trim().toLowerCase(),
      visitor.source,
    ].join("|");

    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(visitor);
  }

  return deduped;
}

function getAdminEnrollmentRequiredCredits(
  nbCredits: number,
  startTs: string,
  endTs: string,
  isPracticeActivity: boolean,
): number {
  if (nbCredits <= 0) {
    return 0;
  }

  if (!isPracticeActivity) {
    return nbCredits;
  }

  const durationHours =
    (new Date(endTs).getTime() - new Date(startTs).getTime()) / (60 * 60 * 1000);

  if (durationHours <= 0) {
    return 0;
  }

  return nbCredits * durationHours;
}

function companionNamesFromRegistration(reg: {
  companion_first_names?: string[] | null;
  participant_names?: string[] | null;
}) {
  const companions = Array.isArray(reg.companion_first_names)
    ? reg.companion_first_names.filter((name) => name.trim())
    : [];
  if (companions.length > 0) return companions;
  const names = Array.isArray(reg.participant_names)
    ? reg.participant_names.filter((name) => name.trim())
    : [];
  return names.length > 1 ? names.slice(1) : [];
}

// Add user to activity session
export async function addUserToSession(
  sessionId: string,
  userId: string,
  deductCredits: boolean,
  options?: {
    participantCount?: number;
    companionName?: string;
  },
) {
  await checkAdmin();
  const adminClient = getAdminClient();
  // Bookings and credits use the household owner id for linked partner logins.
  const accountUserId = await resolveAccountUserId(adminClient, userId);

  const companionName = options?.companionName?.trim() ?? "";
  const participantCount = companionName
    ? Math.min(5, Math.max(2, options?.participantCount ?? 2))
    : Math.min(5, Math.max(1, options?.participantCount ?? 1));

  if (participantCount > 1 && !companionName) {
    return {
      error: "Indiquez le nom de la seconde personne.",
      registration: null,
    };
  }

  const { data: session, error: sessionError } = await adminClient
    .from("session")
    .select("id, start_ts, end_ts, activity_id, activity:activity_id(type, name, discipline, nb_credits)")
    .eq("id", sessionId)
    .maybeSingle();

  if (sessionError || !session) {
    return { error: sessionError?.message ?? "Session introuvable", registration: null };
  }

  const now = Date.now();
  const sessionEnd = new Date(session.end_ts);
  const isFinished = sessionEnd.getTime() <= now;

  if (isFinished && !isSameParisDay(session.start_ts)) {
    return {
      error:
        "Cette session est terminée. L'ajout rétroactif n'est possible que le jour même.",
      registration: null,
    };
  }

  const activity = Array.isArray(session.activity)
    ? session.activity[0]
    : session.activity;
  const isPracticeActivity = PRACTICE_ACTIVITY_TYPES.has(activity?.type ?? "");

  if (isCeramiqueCourseActivity(activity)) {
    const encadreeError = await assertCeramiqueCourseEncadreeAvailable(adminClient, {
      userId: accountUserId,
      activity,
      windows: [
        {
          start: new Date(session.start_ts),
          end: new Date(session.end_ts),
        },
      ],
      participantCount,
    });
    if (encadreeError) {
      return { error: encadreeError, registration: null };
    }
  }

  const requiredCredits =
    getAdminEnrollmentRequiredCredits(
      toCreditAmount(activity?.nb_credits),
      session.start_ts,
      session.end_ts,
      isPracticeActivity,
    ) * participantCount;
  const paymentType = deductCredits && requiredCredits > 0 ? "credits" : "admin";

  if (deductCredits && requiredCredits > 0) {
    await syncUserSubscriptionCredits(adminClient, accountUserId);
    const { total: availableCredits, error: creditsError } =
      await sumCreditsForUser(adminClient, accountUserId);

    if (creditsError) {
      return { error: "Impossible de vérifier les crédits de l'utilisateur", registration: null };
    }

    if (availableCredits < requiredCredits) {
      return {
        error: `Crédits insuffisants. L'utilisateur a ${availableCredits} crédit${availableCredits !== 1 ? "s" : ""} et il en faut ${requiredCredits}.`,
        registration: null,
      };
    }
  }
  
  // Check if registration already exists
  const { data: existing } = await adminClient
    .from("registration")
    .select("id")
    .eq("session_id", sessionId)
    .eq("user_id", accountUserId)
    .maybeSingle();
  
  if (existing) {
    return { error: "Cet utilisateur est déjà inscrit à cette session", registration: null };
  }
  
  const { data, error } = await adminClient
    .from("registration")
    .insert({
      session_id: sessionId,
      user_id: accountUserId,
      payment_type: paymentType,
      participant_count: participantCount,
      companion_first_names: companionName ? [companionName] : [],
      participant_names: companionName ? [companionName] : [],
      reserved_start_ts: isPracticeActivity ? session.start_ts : null,
      reserved_end_ts: isPracticeActivity ? session.end_ts : null,
    })
    .select()
    .maybeSingle();
  
  if (error) {
    console.error("Error adding user to session:", error);
    return { error: error.message, registration: null };
  }
  
  if (!data) {
    return { error: "Failed to create registration", registration: null };
  }

  // CONFIRMED status (+ credit deduction) is created by
  // auto_create_registration_status_trigger — do not insert it again.

  if (isCeramiqueCourseActivity(activity)) {
    const courseRegistrations = await loadCeramiqueCourseRegistrationsForUserSession(
      adminClient,
      { userId: accountUserId, sessionId },
    );
    const participantNamesFromRow = Array.isArray(data.participant_names)
      ? (data.participant_names as string[])
      : companionName
        ? [companionName]
        : [];
    const mirrorError = await mirrorCeramiqueCourseRegistrations(adminClient, {
      userId: accountUserId,
      activity,
      registrations: courseRegistrations.filter(
        (registration) => registration.id === data.id,
      ),
      participantCount,
      participantNames: participantNamesFromRow,
      participantEmails: Array.isArray(data.participant_emails)
        ? (data.participant_emails as string[])
        : [],
    });
    if (mirrorError) {
      await rollbackCeramiqueCourseBooking(adminClient, [data.id]);
      return { error: mirrorError, registration: null };
    }
  }

  if (activity?.type === "pack_decouverte" && session.activity_id) {
    const reservationStart = new Date(data.reserved_start_ts ?? session.start_ts);
    const reservationEnd = new Date(data.reserved_end_ts ?? session.end_ts);
    const participantNamesFromRow = Array.isArray(data.participant_names)
      ? (data.participant_names as string[])
      : companionName
        ? [companionName]
        : [];
    void mirrorDiscoveryPackToEncadreeRegistration(adminClient, {
      userId: accountUserId,
      packRegistrationId: data.id,
      packActivityId: session.activity_id,
      reservationStart,
      reservationEnd,
      participantCount,
      participantNames: participantNamesFromRow,
      participantEmails: Array.isArray(data.participant_emails)
        ? (data.participant_emails as string[])
        : [],
      reservedMachines: Array.isArray(data.reserved_machines)
        ? (data.reserved_machines as string[])
        : [],
    }).catch((err) => {
      console.error("Admin addUserToSession: discovery pack mirror failed", err);
    });
  }
  
  revalidatePath("/admin");
  if (paymentType === "credits") {
    revalidatePath("/account");
    revalidatePath(`/admin/users/${userId}`);
    revalidatePath(`/admin/users/${accountUserId}`);
  }
  return { registration: data, error: null };
}

// Remove user from activity session
export async function removeUserFromSession(registrationId: string) {
  await checkAdmin();
  const supabase = await createClient();

  const { data: registration, error: registrationError } = await supabase
    .from("registration")
    .select("id, payment_type")
    .eq("id", registrationId)
    .maybeSingle();

  if (registrationError || !registration) {
    return { error: registrationError?.message ?? "Inscription introuvable" };
  }

  const registrationIds = await expandAdminCeramiqueLinkedCancellation(
    supabase,
    registration,
  );
  const error = await cancelRegistrationsByIds(supabase, registrationIds);

  if (error) {
    console.error("Error removing user from session:", error);
    return { error };
  }

  revalidatePath("/admin");
  revalidatePath("/account");
  return { error: null };
}

/** Clear workshop machine reservation on a practice registration (keeps the booking). */
export async function clearRegistrationReservedMachines(registrationId: string) {
  await checkAdmin();
  const supabase = await createClient();

  if (!UUID_RE.test(registrationId)) {
    return { error: "Identifiant d'inscription invalide" };
  }

  const { data, error } = await supabase
    .from("registration")
    .update({ reserved_machines: [] })
    .eq("id", registrationId)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("Error clearing reserved machines:", error);
    return { error: error.message };
  }

  if (!data) {
    return { error: "Inscription introuvable" };
  }

  revalidatePath("/admin");
  return { error: null };
}

/**
 * Move an active registration to another session of the same activity,
 * preserving participant_count and companion_first_names (duo / 2nd person).
 */
export async function moveRegistrationToSession(
  registrationId: string,
  targetSessionId: string,
  options?: {
    companionName?: string;
  },
) {
  await checkAdmin();
  const supabase = await createClient();

  if (!UUID_RE.test(registrationId) || !UUID_RE.test(targetSessionId)) {
    return { error: "Identifiants invalides" };
  }

  const { data: registration, error: registrationError } = await supabase
    .from("registration")
    .select(
      "id, user_id, session_id, participant_count, companion_first_names, participant_names, participant_emails, reserved_start_ts, reserved_end_ts, payment_type, session:session_id(id, activity_id, start_ts, end_ts, activity:activity_id(type, name, discipline))",
    )
    .eq("id", registrationId)
    .maybeSingle();

  if (registrationError || !registration) {
    return { error: registrationError?.message ?? "Inscription introuvable" };
  }

  const { data: latestStatus } = await supabase
    .from("registration_status")
    .select("status")
    .eq("registration_id", registrationId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestStatus?.status === "CANCELLED") {
    return { error: "Cette inscription est déjà annulée" };
  }

  if (isCeramiqueCourseMirrorPayment(registration.payment_type)) {
    return {
      error:
        "Cette réservation est liée à un cours de céramique. Déplacez le cours.",
    };
  }

  const sourceSession = Array.isArray(registration.session)
    ? registration.session[0]
    : registration.session;

  if (!sourceSession) {
    return { error: "Session d'origine introuvable" };
  }

  if (sourceSession.id === targetSessionId) {
    return { error: "L'inscription est déjà sur cette session" };
  }

  const { data: targetSession, error: targetError } = await supabase
    .from("session")
    .select("id, activity_id, start_ts, end_ts, activity:activity_id(type)")
    .eq("id", targetSessionId)
    .maybeSingle();

  if (targetError || !targetSession) {
    return { error: targetError?.message ?? "Session cible introuvable" };
  }

  if (targetSession.activity_id !== sourceSession.activity_id) {
    return {
      error: "La session cible doit appartenir à la même activité",
    };
  }

  const now = Date.now();
  const targetEnd = new Date(targetSession.end_ts);
  if (targetEnd.getTime() <= now && !isSameParisDay(targetSession.start_ts)) {
    return {
      error:
        "Cette session est terminée. Le déplacement n'est possible que le jour même.",
    };
  }

  const { data: existingOnTarget } = await supabase
    .from("registration")
    .select("id")
    .eq("session_id", targetSessionId)
    .eq("user_id", registration.user_id)
    .neq("id", registrationId)
    .maybeSingle();

  if (existingOnTarget) {
    const { data: existingStatus } = await supabase
      .from("registration_status")
      .select("status")
      .eq("registration_id", existingOnTarget.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingStatus?.status !== "CANCELLED") {
      return {
        error: "Cet utilisateur est déjà inscrit à la session cible",
      };
    }
  }

  const activity = Array.isArray(targetSession.activity)
    ? targetSession.activity[0]
    : targetSession.activity;
  const isPracticeActivity = PRACTICE_ACTIVITY_TYPES.has(activity?.type ?? "");

  const companionName = options?.companionName?.trim() ?? "";
  const existingCompanions = companionNamesFromRegistration(registration);
  const nextCompanions = options
    ? companionName
      ? [companionName]
      : []
    : existingCompanions;
  const participantCount = options
    ? nextCompanions.length + 1
    : Math.max(
        nextCompanions.length + 1,
        Math.max(1, Number(registration.participant_count) || 1),
      );

  const sourceActivity = Array.isArray(sourceSession.activity)
    ? sourceSession.activity[0]
    : sourceSession.activity;
  const shouldRemirrorCeramiqueCourse = isCeramiqueCourseActivity(sourceActivity);

  if (shouldRemirrorCeramiqueCourse) {
    const encadreeError = await assertCeramiqueCourseEncadreeAvailable(supabase, {
      userId: registration.user_id,
      activity: sourceActivity,
      windows: [
        {
          start: new Date(targetSession.start_ts),
          end: new Date(targetSession.end_ts),
        },
      ],
      participantCount,
    });
    if (encadreeError) {
      return { error: encadreeError };
    }
  }

  const { error: updateError } = await supabase
    .from("registration")
    .update({
      session_id: targetSessionId,
      reserved_start_ts: isPracticeActivity ? targetSession.start_ts : null,
      reserved_end_ts: isPracticeActivity ? targetSession.end_ts : null,
      participant_count: participantCount,
      companion_first_names: nextCompanions,
      participant_names: nextCompanions,
    })
    .eq("id", registrationId);

  if (updateError) {
    console.error("Error moving registration:", updateError);
    return { error: updateError.message };
  }

  if (shouldRemirrorCeramiqueCourse) {
    const previousMirrorIds = await expandAdminCeramiqueLinkedCancellation(
      supabase,
      { id: registrationId, payment_type: registration.payment_type },
    );
    const mirrorIdsToCancel = previousMirrorIds.filter((id) => id !== registrationId);
    const cancelError = await cancelRegistrationsByIds(supabase, mirrorIdsToCancel);
    if (cancelError) {
      console.error("Error cancelling previous ceramique course mirrors:", cancelError);
    }

    const participantNames = Array.isArray(registration.participant_names)
      ? (registration.participant_names as string[])
      : nextCompanions;
    const participantEmails = Array.isArray(registration.participant_emails)
      ? (registration.participant_emails as string[])
      : [];
    const mirrorError = await mirrorCeramiqueCourseRegistrations(supabase, {
      userId: registration.user_id,
      activity: sourceActivity,
      registrations: [
        {
          id: registrationId,
          sessionId: targetSessionId,
          start: new Date(targetSession.start_ts),
          end: new Date(targetSession.end_ts),
        },
      ],
      participantCount,
      participantNames,
      participantEmails,
    });
    if (mirrorError) {
      await supabase
        .from("registration")
        .update({
          session_id: sourceSession.id,
          reserved_start_ts: registration.reserved_start_ts,
          reserved_end_ts: registration.reserved_end_ts,
          participant_count: registration.participant_count,
          companion_first_names: registration.companion_first_names,
          participant_names: registration.participant_names,
        })
        .eq("id", registrationId);
      await mirrorCeramiqueCourseRegistrations(supabase, {
        userId: registration.user_id,
        activity: sourceActivity,
        registrations: [
          {
            id: registrationId,
            sessionId: sourceSession.id,
            start: new Date(sourceSession.start_ts),
            end: new Date(sourceSession.end_ts),
          },
        ],
        participantCount: Math.max(1, Number(registration.participant_count) || 1),
        participantNames,
        participantEmails,
      });
      return { error: mirrorError };
    }
  }

  revalidatePath("/admin");
  revalidatePath("/account");
  revalidatePath(`/admin/users/${registration.user_id}`);
  return { error: null };
}

// Get sessions from a given week for batch creation
export async function getWeekSessions(activityId: string, weekOffset: number = -1) {
  await checkAdmin();
  const supabase = await createClient();

  const weekMonday = getParisWeekMonday(weekOffset);
  const weekStart = parseParisDateTime(weekMonday, "00:00");
  const weekEnd = parseParisDateTime(addParisCalendarDays(weekMonday, 7), "00:00");

  const { data: sessions, error } = await supabase
    .from("session")
    .select("id, start_ts, end_ts, activity_id, max_registrations")
    .eq("activity_id", activityId)
    .gte("start_ts", weekStart.toISOString())
    .lt("start_ts", weekEnd.toISOString())
    .order("start_ts");

  if (error) {
    return { error: error.message, sessions: [] };
  }

  return { sessions: sessions || [], error: null };
}

/** @deprecated Use getWeekSessions */
export async function getPreviousWeekSessions(activityId: string, weekOffset: number = -1) {
  return getWeekSessions(activityId, weekOffset);
}

function sessionSlotKey(startTs: string, endTs: string): string {
  return `${new Date(startTs).getTime()}|${new Date(endTs).getTime()}`;
}

// Create a single session
export async function createSession(
  activityId: string,
  start_ts: string,
  end_ts: string,
  max_registrations: number | null,
  sessionGroupId: string | null = null,
) {
  await checkAdmin();
  const supabase = await createClient();

  const { data: existing, error: existingError } = await supabase
    .from("session")
    .select("id, start_ts, end_ts")
    .eq("activity_id", activityId)
    .eq("start_ts", start_ts)
    .eq("end_ts", end_ts)
    .maybeSingle();

  if (existingError) {
    console.error("Error checking duplicate session:", existingError);
    return { error: existingError.message, session: null };
  }

  if (existing) {
    return {
      error: "Un créneau identique existe déjà pour cette activité (même horaires).",
      session: null,
    };
  }

  const { data, error } = await supabase
    .from("session")
    .insert({
      activity_id: activityId,
      start_ts,
      end_ts,
      session_group_id: sessionGroupId,
      max_registrations,
    })
    .select()
    .single();
  
  if (error) {
    console.error("Error creating session:", error);
    return { error: error.message, session: null };
  }
  
  revalidatePath("/admin");
  revalidatePath("/cours");
  return { session: data, error: null };
}

export type ActivitySessionSlotInput = {
  start_ts: string;
  end_ts: string;
  max_registrations: number | null;
};

export async function getUpcomingSessionsForActivity(activityId: string) {
  await checkAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("session")
    .select("id, start_ts, end_ts, max_registrations, session_group_id")
    .eq("activity_id", activityId)
    .gte("start_ts", new Date(Date.now() - 15 * 60 * 1000).toISOString())
    .order("start_ts", { ascending: true })
    .limit(50);

  if (error) {
    console.error("Error fetching upcoming sessions for activity:", error);
    return { error: error.message, sessions: [] as Array<{
      id: string;
      start_ts: string;
      end_ts: string;
      max_registrations: number | null;
      session_group_id: string | null;
    }> };
  }

  return { sessions: data ?? [], error: null };
}

export async function createSessionsForActivity(
  activityId: string,
  slots: ActivitySessionSlotInput[],
  options?: { groupAsMultiDay?: boolean; sessionGroupId?: string | null },
) {
  await checkAdmin();

  if (!UUID_RE.test(activityId)) {
    return { error: "Activité invalide", created: 0 };
  }

  if (slots.length === 0) {
    return { error: null, created: 0 };
  }

  let sessionGroupId: string | null = null;
  const requestedGroupId = options?.sessionGroupId?.trim() || null;
  if (requestedGroupId) {
    if (!UUID_RE.test(requestedGroupId)) {
      return { error: "Session invalide", created: 0 };
    }
    const supabase = await createClient();
    const { data: existingGroup, error: groupError } = await supabase
      .from("session")
      .select("id")
      .eq("activity_id", activityId)
      .eq("session_group_id", requestedGroupId)
      .limit(1);
    if (groupError || !existingGroup?.length) {
      return {
        error: groupError?.message ?? "Cette session en plusieurs parties est introuvable.",
        created: 0,
      };
    }
    sessionGroupId = requestedGroupId;
  } else if (Boolean(options?.groupAsMultiDay) && slots.length > 1) {
    sessionGroupId = crypto.randomUUID();
  }

  const results = await Promise.all(
    slots.map((slot) =>
      createSession(
        activityId,
        slot.start_ts,
        slot.end_ts,
        slot.max_registrations,
        sessionGroupId,
      ),
    ),
  );

  const errors = results
    .map((result) => result.error)
    .filter((message): message is string => Boolean(message));
  const created = results.filter((result) => result.session).length;

  if (errors.length > 0 && created === 0) {
    return { error: errors[0], created: 0 };
  }

  revalidatePath("/admin");
  revalidatePath("/cours");

  return {
    created,
    error:
      errors.length > 0
        ? `${created} date${created > 1 ? "s" : ""} créée${created > 1 ? "s" : ""}, ${errors.length} ignorée${errors.length > 1 ? "s" : ""} (${errors[0]}).`
        : null,
  };
}

// Create activities by batch based on a source week
export async function createActivitiesBatch(
  activityId: string,
  weekOffset: number = -1,
  targetWeekOffset: number = 0,
  sessionIds?: string[],
) {
  await checkAdmin();
  const supabase = await createClient();

  const { sessions, error: fetchError } = await getWeekSessions(activityId, weekOffset);

  if (fetchError || !sessions || sessions.length === 0) {
    return {
      error: "Aucune session trouvée dans la semaine sélectionnée pour cette activité",
      created: 0,
      warning: null,
    };
  }

  const allowedSessionIds =
    sessionIds?.length ? new Set(sessionIds) : null;
  const sessionsToCopy = allowedSessionIds
    ? sessions.filter((session) => allowedSessionIds.has(session.id))
    : sessions;

  if (sessionsToCopy.length === 0) {
    return {
      error: "Aucun créneau sélectionné pour cette activité",
      created: 0,
      warning: null,
    };
  }

  const weeksAhead = targetWeekOffset - weekOffset;

  const newSessions = sessionsToCopy.map((session) => ({
    activity_id: activityId,
    start_ts: shiftParisTimestampByWeeks(session.start_ts, weeksAhead),
    end_ts: shiftParisTimestampByWeeks(session.end_ts, weeksAhead),
    max_registrations: session.max_registrations,
  }));

  const targetWeekMonday = getParisWeekMonday(targetWeekOffset);
  const targetWeekStart = parseParisDateTime(targetWeekMonday, "00:00");
  const targetWeekEnd = parseParisDateTime(addParisCalendarDays(targetWeekMonday, 7), "00:00");

  const { data: existingSessions, error: existingError } = await supabase
    .from("session")
    .select("id, start_ts, end_ts")
    .eq("activity_id", activityId)
    .gte("start_ts", targetWeekStart.toISOString())
    .lt("start_ts", targetWeekEnd.toISOString());

  if (existingError) {
    console.error("Error fetching existing target sessions:", existingError);
    return { error: existingError.message, created: 0, warning: null };
  }

  const existingKeys = new Set(
    (existingSessions ?? []).map((session) =>
      sessionSlotKey(session.start_ts, session.end_ts),
    ),
  );

  const sessionsToInsert = newSessions.filter(
    (session) => !existingKeys.has(sessionSlotKey(session.start_ts, session.end_ts)),
  );
  const skipped = newSessions.length - sessionsToInsert.length;

  if (sessionsToInsert.length === 0) {
    return {
      created: 0,
      error: null,
      warning:
        skipped > 0
          ? `${skipped} créneau${skipped > 1 ? "x" : ""} ignoré${skipped > 1 ? "s" : ""} (déjà présent${skipped > 1 ? "s" : ""} dans la semaine cible).`
          : null,
    };
  }

  const { data, error } = await supabase
    .from("session")
    .insert(sessionsToInsert)
    .select();

  if (error) {
    console.error("Error creating batch sessions:", error);
    return { error: error.message, created: 0, warning: null };
  }

  revalidatePath("/admin");

  const warning =
    skipped > 0
      ? `${skipped} créneau${skipped > 1 ? "x" : ""} ignoré${skipped > 1 ? "s" : ""} (déjà présent${skipped > 1 ? "s" : ""} dans la semaine cible).`
      : null;

  return { created: data?.length || 0, error: null, warning };
}

export async function getWeekSessionsForActivities(
  activityIds: string[],
  weekOffset: number = -1,
) {
  await checkAdmin();

  if (activityIds.length === 0) {
    return { sessions: [], error: null };
  }

  const supabase = await createClient();
  const weekMonday = getParisWeekMonday(weekOffset);
  const weekStart = parseParisDateTime(weekMonday, "00:00");
  const weekEnd = parseParisDateTime(addParisCalendarDays(weekMonday, 7), "00:00");

  const { data: sessions, error } = await supabase
    .from("session")
    .select("id, start_ts, end_ts, activity_id, max_registrations")
    .in("activity_id", activityIds)
    .gte("start_ts", weekStart.toISOString())
    .lt("start_ts", weekEnd.toISOString())
    .order("start_ts");

  if (error) {
    return { error: error.message, sessions: [] };
  }

  return { sessions: sessions || [], error: null };
}

export async function createActivitiesBatchMulti(
  activityIds: string[],
  weekOffset: number = -1,
  targetWeekOffset: number = 0,
  selectedSessionIds?: string[],
) {
  await checkAdmin();

  const sessionIdsByActivity = new Map<string, string[]>();
  if (selectedSessionIds?.length) {
    const { sessions, error } = await getWeekSessionsForActivities(
      activityIds,
      weekOffset,
    );
    if (error) {
      return { error, created: 0, warning: null };
    }
    const allowed = new Set(selectedSessionIds);
    for (const session of sessions ?? []) {
      if (!allowed.has(session.id)) continue;
      const bucket = sessionIdsByActivity.get(session.activity_id) ?? [];
      bucket.push(session.id);
      sessionIdsByActivity.set(session.activity_id, bucket);
    }
    activityIds = [...sessionIdsByActivity.keys()];
  }

  if (activityIds.length === 0) {
    return {
      error: selectedSessionIds?.length
        ? "Sélectionnez au moins un créneau à copier"
        : "Sélectionnez au moins une activité à copier",
      created: 0,
      warning: null,
    };
  }

  const results = await Promise.all(
    activityIds.map((activityId) =>
      createActivitiesBatch(
        activityId,
        weekOffset,
        targetWeekOffset,
        sessionIdsByActivity.get(activityId),
      ),
    ),
  );

  const errors = results.filter((result) => result.error);
  if (errors.length === activityIds.length) {
    return {
      error: errors[0]?.error ?? "Aucune session créée",
      created: 0,
      warning: null,
    };
  }

  const created = results.reduce((sum, result) => sum + (result.created ?? 0), 0);
  const warnings = results
    .map((result) => result.warning)
    .filter((warning): warning is string => Boolean(warning));

  revalidatePath("/admin");

  return {
    created,
    error: null,
    warning:
      warnings.length > 0
        ? warnings.join(" ")
        : errors.length > 0
          ? `${errors.length} activité${errors.length > 1 ? "s" : ""} ignorée${errors.length > 1 ? "s" : ""} (aucune session source).`
          : null,
  };
}

// Get all activities
export async function getAllActivities() {
  await checkAdmin();
  const supabase = await createClient();
  
  const activityColumns =
    "id, name, nb_credits, type, price, description, image_url, image_urls, square_product_id, level, audience, discipline, disciplines";
  let { data: activities, error } = await supabase
    .from("activity")
    .select(`${activityColumns}, duration_minutes`)
    .is("deleted_at", null)
    .order("type, name");

  if (error && (error.code === "42703" || /duration_minutes/.test(error.message))) {
    const fallback = await supabase
      .from("activity")
      .select(activityColumns)
      .is("deleted_at", null)
      .order("type, name");
    activities = (fallback.data ?? []).map((activity) => ({
      ...activity,
      duration_minutes: null,
    }));
    error = fallback.error;
  }
  
  if (error) {
    console.error("Error fetching activities:", error);
    return { error: error.message, activities: [] };
  }
  
  return { activities: activities || [], error: null };
}

export async function getActivityInterestCounts() {
  await checkAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("activity_interest")
    .select("activity_id");

  if (error) {
    console.error("Error fetching activity interest counts:", error);
    return { error: error.message, counts: {} as Record<string, number> };
  }

  const counts: Record<string, number> = {};

  for (const row of data ?? []) {
    counts[row.activity_id] = (counts[row.activity_id] ?? 0) + 1;
  }

  return { error: null, counts };
}

export async function createCourseDiscipline(label: string) {
  await checkAdmin();
  const supabase = await createClient();
  const trimmed = label.trim();
  if (trimmed.length < 2) {
    return { error: "Le nom de la discipline est trop court", discipline: null };
  }

  const slug = trimmed
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    return { error: "Nom de discipline invalide", discipline: null };
  }

  const { data, error } = await supabase
    .from("course_discipline")
    .insert({ slug, label: trimmed, sort_order: 50 })
    .select("slug, label, sort_order")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") {
      return { error: "Cette discipline existe déjà", discipline: null };
    }
    console.error("Error creating course discipline:", error);
    return { error: error.message, discipline: null };
  }

  revalidatePath("/admin");
  revalidatePath("/cours");
  return { error: null, discipline: data };
}

export async function listCourseDisciplines() {
  await checkAdmin();
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("course_discipline")
    .select("slug, label, sort_order")
    .order("sort_order", { ascending: true })
    .order("label", { ascending: true });

  if (error) {
    console.error("Error listing course disciplines:", error);
    return { error: error.message, disciplines: [] as { slug: string; label: string }[] };
  }

  return { error: null, disciplines: data ?? [] };
}

export async function updateActivityCredits(id: string, nb_credits: number | null) {
  await checkAdmin();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("activity")
    .update({ nb_credits })
    .eq("id", id)
    .select("id, name, nb_credits, type");

  if (error) {
    console.error("Error updating activity credits:", error);
    return { error: error.message, activity: null };
  }

  if (!data || data.length === 0) {
    return { error: "Activity not found", activity: null };
  }

  revalidatePath("/admin");
  revalidatePath("/pratique-libre");
  revalidatePath("/reserver");
  return { activity: data[0], error: null };
}

// Create a new activity
export async function createActivity(
  name: string,
  nb_credits: number | null,
  type: string,
  price: number | null,
  description: string | null,
  imageUrls: string[] | null = null,
  squareProductId: string | null = null,
  level: string | null = null,
  audience: string | null = null,
  discipline: string | null = null,
  disciplines: string[] | null = null,
  durationMinutes: number | null = null,
) {
  await checkAdmin();
  const supabase = await createClient();
  
  if (!type) {
    return { error: "Le type est requis", activity: null };
  }

  const normalizedImageUrls = (imageUrls ?? [])
    .map((url) => url.trim())
    .filter(Boolean);

  if (normalizedImageUrls.length === 0 && type !== "visite" && type !== "cours") {
    return { error: "Une image est requise", activity: null };
  }

  if (
    durationMinutes !== null &&
    (!Number.isFinite(durationMinutes) || durationMinutes <= 0)
  ) {
    return { error: "La durée du cours doit être positive", activity: null };
  }

  const normalizedDisciplines = (disciplines ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const primaryDiscipline =
    normalizedDisciplines[0] ?? (discipline?.trim().toLowerCase() || null);
  const disciplinesToStore =
    normalizedDisciplines.length > 0
      ? normalizedDisciplines
      : primaryDiscipline
        ? [primaryDiscipline]
        : null;
  
  const { data, error } = await supabase
    .from("activity")
    .insert({
      name,
      nb_credits,
      type,
      price: price || null,
      description: description || null,
      image_url: normalizedImageUrls[0] ?? null,
      image_urls: normalizedImageUrls,
      square_product_id: squareProductId || null,
      level: level || null,
      audience: audience || null,
      discipline: primaryDiscipline,
      disciplines: disciplinesToStore,
      duration_minutes: durationMinutes,
    })
    .select()
    .maybeSingle();
  
  if (error) {
    console.error("Error creating activity:", error);
    return { error: error.message, activity: null };
  }
  
  if (!data) {
    return { error: "Failed to create activity", activity: null };
  }
  
  revalidatePath("/admin");
  revalidatePath("/", "layout");
  revalidatePath("/atelier");
  revalidatePath("/pratique-libre");
  revalidatePath("/cours", "layout");
  return { activity: data, error: null };
}

// Update an activity
export async function updateActivity(
  id: string,
  name: string,
  nb_credits: number | null,
  type: string,
  price: number | null,
  description: string | null,
  imageUrls: string[] | null = null,
  squareProductId: string | null = null,
  level: string | null = null,
  audience: string | null = null,
  discipline: string | null = null,
  disciplines: string[] | null = null,
  durationMinutes: number | null = null,
) {
  await checkAdmin();
  const supabase = await createClient();
  
  if (!type) {
    return { error: "Le type est requis", activity: null };
  }

  if (
    durationMinutes !== null &&
    (!Number.isFinite(durationMinutes) || durationMinutes <= 0)
  ) {
    return { error: "La durée du cours doit être positive", activity: null };
  }

  const normalizedImageUrls = (imageUrls ?? [])
    .map((url) => url.trim())
    .filter(Boolean);

  const normalizedDisciplines = (disciplines ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const primaryDiscipline =
    normalizedDisciplines[0] ?? (discipline?.trim().toLowerCase() || null);
  const disciplinesToStore =
    normalizedDisciplines.length > 0
      ? normalizedDisciplines
      : primaryDiscipline
        ? [primaryDiscipline]
        : null;
  
  const { data, error } = await supabase
    .from("activity")
    .update({
      name,
      nb_credits,
      type,
      price: price || null,
      description: description || null,
      image_url: normalizedImageUrls[0] ?? null,
      image_urls: normalizedImageUrls,
      square_product_id: squareProductId || null,
      level: level || null,
      audience: audience || null,
      discipline: primaryDiscipline,
      disciplines: disciplinesToStore,
      duration_minutes: durationMinutes,
    })
    .eq("id", id)
    .select();
  
  if (error) {
    console.error("Error updating activity:", error);
    return { error: error.message, activity: null };
  }
  
  if (!data || data.length === 0) {
    return { error: "Activity not found", activity: null };
  }
  
  revalidatePath("/admin");
  revalidatePath("/", "layout");
  revalidatePath("/atelier");
  revalidatePath("/pratique-libre");
  revalidatePath("/cours", "layout");
  return { activity: data[0], error: null };
}

// Update a session
export async function updateSession(
  sessionId: string,
  start_ts: string,
  end_ts: string,
  max_registrations: number | null
) {
  await checkAdmin();
  const supabase = await createClient();
  
  const { data, error } = await supabase
    .from("session")
    .update({
      start_ts,
      end_ts,
      max_registrations,
    })
    .eq("id", sessionId)
    .select()
    .single();
  
  if (error) {
    console.error("Error updating session:", error);
    return { error: error.message, session: null };
  }
  
  revalidatePath("/admin");
  revalidatePath("/cours");
  return { session: data, error: null };
}

// Soft delete an activity
export async function deleteActivity(id: string) {
  await checkAdmin();
  const supabase = await createClient();
  const now = new Date().toISOString();

  const { data: futureSessions, error: sessionsError } = await supabase
    .from("session")
    .select("id")
    .eq("activity_id", id)
    .gte("start_ts", now);

  if (sessionsError) {
    return { error: sessionsError.message };
  }

  const futureSessionIds = futureSessions?.map((session) => session.id) ?? [];

  if (futureSessionIds.length > 0) {
    const { data: registrations, error: registrationsError } = await supabase
      .from("registration")
      .select("id")
      .in("session_id", futureSessionIds);

    if (registrationsError) {
      return { error: registrationsError.message };
    }

    const registrationIds = registrations?.map((registration) => registration.id) ?? [];

    if (registrationIds.length > 0) {
      const { data: statuses, error: statusesError } = await supabase
        .from("registration_status")
        .select("registration_id, status, created_at")
        .in("registration_id", registrationIds)
        .order("created_at", { ascending: false });

      if (statusesError) {
        return { error: statusesError.message };
      }

      const activeRegistrationIds = new Set(registrationIds);
      const seenRegistrationIds = new Set<string>();

      for (const status of statuses ?? []) {
        if (seenRegistrationIds.has(status.registration_id)) {
          continue;
        }

        seenRegistrationIds.add(status.registration_id);

        if (status.status === "CANCELLED") {
          activeRegistrationIds.delete(status.registration_id);
        }
      }

      const cancellations = Array.from(activeRegistrationIds).map((registrationId) => ({
        registration_id: registrationId,
        status: "CANCELLED",
      }));

      if (cancellations.length > 0) {
        const { error: cancellationError } = await supabase
          .from("registration_status")
          .insert(cancellations);

        if (cancellationError) {
          return { error: cancellationError.message };
        }
      }
    }

    const { error: futureSessionsDeleteError } = await supabase
      .from("session")
      .delete()
      .in("id", futureSessionIds);

    if (futureSessionsDeleteError) {
      return { error: futureSessionsDeleteError.message };
    }
  }

  const { error } = await supabase
    .from("activity")
    .update({ deleted_at: now })
    .eq("id", id);
  
  if (error) {
    console.error("Error deleting activity:", error);
    return { error: error.message };
  }
  
  revalidatePath("/admin");
  return { error: null };
}

// Delete a session
export async function deleteSession(sessionId: string) {
  await checkAdmin();
  const supabase = await createClient();
  
  // Check if there are any registrations for this session
  const { data: registrations, error: registrationsError } = await supabase
    .from("registration")
    .select("id")
    .eq("session_id", sessionId)
    .limit(1);
  
  if (registrationsError) {
    return { error: registrationsError.message };
  }
  
  if (registrations && registrations.length > 0) {
    return { error: "Impossible de supprimer une session qui a des inscriptions. Annulez d'abord toutes les inscriptions." };
  }

  const { data: publicSubscriptions, error: publicSubscriptionsError } =
    await supabase
      .from("public_session_subscription")
      .select("id")
      .eq("session_id", sessionId)
      .limit(1);

  if (publicSubscriptionsError) {
    return { error: publicSubscriptionsError.message };
  }

  if (publicSubscriptions && publicSubscriptions.length > 0) {
    return { error: "Impossible de supprimer une session qui a des inscriptions publiques." };
  }
  
  const { error } = await supabase
    .from("session")
    .delete()
    .eq("id", sessionId);
  
  if (error) {
    console.error("Error deleting session:", error);
    return { error: error.message };
  }
  
  revalidatePath("/admin");
  revalidatePath("/cours");
  return { error: null };
}

export async function deleteSessions(sessionIds: string[]) {
  await checkAdmin();

  const uniqueIds = [
    ...new Set(
      sessionIds
        .map((id) => id.trim())
        .filter((id) => UUID_RE.test(id)),
    ),
  ];

  if (uniqueIds.length === 0) {
    return {
      error: "Aucun créneau sélectionné",
      deleted: 0,
      skipped: 0,
      failures: [] as { sessionId: string; error: string }[],
    };
  }

  const failures: { sessionId: string; error: string }[] = [];
  let deleted = 0;
  let skipped = 0;

  for (const sessionId of uniqueIds) {
    const result = await deleteSession(sessionId);
    if (result.error) {
      if (
        result.error.includes("inscriptions") ||
        result.error.includes("inscriptions publiques")
      ) {
        skipped += 1;
      }
      failures.push({ sessionId, error: result.error });
      continue;
    }
    deleted += 1;
  }

  revalidatePath("/admin");

  if (deleted === 0 && failures.length > 0) {
    return {
      error:
        failures.length === 1
          ? failures[0].error
          : `${failures.length} créneaux n'ont pas pu être supprimés (souvent parce qu'ils ont des inscriptions).`,
      deleted,
      skipped,
      failures,
    };
  }

  return { error: null, deleted, skipped, failures };
}

export type InternalProductRow = {
  slug: string;
  kind: SquareProductKind;
  name: string;
  description: string;
  amount_cents: number;
  credits: number;
  sort_order: number;
  enabled: boolean;
};

export type SquareProductMappingRow = {
  internal_slug: string;
  catalog_object_id: string;
  catalog_label: string;
  updated_at: string;
};

export type InternalProductWithMappings = InternalProductRow & {
  mapping?: SquareProductMappingRow;
};

function productToInternalRow(
  product: SquareProduct,
  sortOrder: number,
): InternalProductRow {
  return {
    slug: product.id,
    kind: product.kind,
    name: product.name,
    description: product.description,
    amount_cents: product.amountCents,
    credits: product.credits,
    sort_order: sortOrder,
    enabled: true,
  };
}

export async function getSquareAdminContext() {
  await checkAdmin();
  const environment = getSquareEnvironment();

  return {
    environment,
    environmentLabel: getSquareEnvironmentLabel(environment),
  };
}

export async function fetchSquareApiCatalog() {
  await checkAdmin();

  try {
    const variations = await listSquareCatalogVariations();
    const environment = getSquareEnvironment();

    return {
      environment,
      environmentLabel: getSquareEnvironmentLabel(environment),
      variations,
      error: null,
    };
  } catch (error) {
    return {
      environment: getSquareEnvironment(),
      environmentLabel: getSquareEnvironmentLabel(getSquareEnvironment()),
      variations: [],
      error: error instanceof Error ? error.message : "Impossible de charger le catalogue Square",
    };
  }
}

export async function getInternalProductsWithMappings() {
  await checkAdmin();
  const admin = getAdminClient();

  const { data: mappings, error: mappingsError } = await admin
    .from("square_product_mapping")
    .select("*");

  if (mappingsError) {
    return { products: [] as InternalProductWithMappings[], error: mappingsError.message };
  }

  const mappingMap = new Map<string, SquareProductMappingRow>();

  for (const mapping of (mappings ?? []) as SquareProductMappingRow[]) {
    mappingMap.set(mapping.internal_slug, mapping);
  }

  const productsWithMappings = DEFAULT_SQUARE_PRODUCTS.map((product, index) => {
    const row = productToInternalRow(product, (index + 1) * 10);

    return {
      ...row,
      mapping: mappingMap.get(row.slug),
    };
  });

  return { products: productsWithMappings, error: null };
}

export async function setSquareProductMapping({
  internalSlug,
  catalogObjectId,
  catalogLabel,
}: {
  internalSlug: string;
  catalogObjectId: string | null;
  catalogLabel?: string;
}) {
  await checkAdmin();
  const admin = getAdminClient();
  const normalizedSlug = internalSlug.trim();
  const normalizedCatalogId = catalogObjectId?.trim() ?? "";

  if (!normalizedSlug) {
    return { error: "Identifiant interne requis" };
  }

  if (!normalizedCatalogId) {
    const { error } = await admin
      .from("square_product_mapping")
      .delete()
      .eq("internal_slug", normalizedSlug);

    if (error) {
      return { error: error.message };
    }

    revalidatePath("/admin");
    revalidatePath("/account");
    revalidatePath("/pratique-libre");
    return { error: null };
  }

  const { error: deleteError } = await admin
    .from("square_product_mapping")
    .delete()
    .eq("internal_slug", normalizedSlug);

  if (deleteError) {
    return { error: deleteError.message };
  }

  const { error: insertError } = await admin.from("square_product_mapping").insert({
    internal_slug: normalizedSlug,
    catalog_object_id: normalizedCatalogId,
    catalog_label: catalogLabel?.trim() || normalizedCatalogId,
    updated_at: new Date().toISOString(),
  });

  if (insertError) {
    return { error: insertError.message };
  }

  revalidatePath("/admin");
  revalidatePath("/account");
  revalidatePath("/pratique-libre");
  return { error: null };
}



export async function getEmailTemplates() {
  await checkAdmin();

  const templates = await Promise.all(
    EMAIL_TEMPLATE_KEYS.map(async (templateKey) => loadEmailTemplate(templateKey)),
  );

  return { error: null, templates };
}

export async function saveEmailTemplate(
  templateKey: EmailTemplateKey,
  subject: string,
  bodyHtml: string,
) {
  const adminUser = await checkAdmin();
  const supabase = await createClient();

  const normalizedSubject = subject.trim();
  const normalizedBody = bodyHtml.trim();

  if (!normalizedSubject || !normalizedBody) {
    return { error: "Le sujet et le contenu sont requis." };
  }

  if (!EMAIL_TEMPLATE_KEYS.includes(templateKey)) {
    return { error: "Modèle d'e-mail invalide." };
  }

  const { error } = await supabase.from("email_template").upsert(
    {
      template_key: templateKey,
      subject: normalizedSubject,
      body_html: normalizedBody,
      updated_at: new Date().toISOString(),
      updated_by: adminUser.id,
    },
    { onConflict: "template_key" },
  );

  if (error) {
    return { error: error.message };
  }

  revalidatePath("/admin");
  return { error: null };
}

export async function resetEmailTemplate(templateKey: EmailTemplateKey) {
  await checkAdmin();
  const supabase = await createClient();

  if (!EMAIL_TEMPLATE_KEYS.includes(templateKey)) {
    return { error: "Modèle d'e-mail invalide." };
  }

  const { error } = await supabase
    .from("email_template")
    .delete()
    .eq("template_key", templateKey);

  if (error) {
    return { error: error.message };
  }

  revalidatePath("/admin");
  return {
    error: null,
    template: getDefaultEmailTemplate(templateKey),
  };
}

export async function getUserSubscriptionForAdmin(userId: string) {
  await checkAdmin();
  const adminClient = getAdminClient();
  const accountUserId = await resolveAccountUserId(adminClient, userId);
  await syncUserSubscriptionCredits(adminClient, accountUserId);
  const subscription = await loadUserSubscription(adminClient, accountUserId);
  return { subscription, accountUserId, error: null };
}

export async function saveUserSubscription({
  userId,
  isActive,
  startDate,
  monthlyCredits,
  creditsUsableUntil,
}: {
  userId: string;
  isActive: boolean;
  startDate: string | null;
  monthlyCredits: number;
  creditsUsableUntil?: string | null;
}) {
  const adminUser = await checkAdmin();
  const adminClient = getAdminClient();
  const accountUserId = await resolveAccountUserId(adminClient, userId);

  const normalizedStart = startDate?.trim() || null;
  const credits = Number(monthlyCredits);

  if (isActive) {
    if (!normalizedStart || !/^\d{4}-\d{2}-\d{2}$/.test(normalizedStart)) {
      return { error: "Indiquez la date de début de l'abonnement." };
    }
    if (!Number.isFinite(credits) || credits <= 0) {
      return { error: "Indiquez un nombre de crédits mensuels supérieur à 0." };
    }
  }

  const existing = await loadUserSubscription(adminClient, accountUserId);
  const wasActive = Boolean(existing?.is_active);
  const today = formatParisDate(new Date());

  let usableUntil: string | null = null;
  let deactivatedAt: string | null = existing?.deactivated_at ?? null;

  if (!isActive && wasActive) {
    const requested = creditsUsableUntil?.trim() || defaultCreditsUsableUntil(today);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requested)) {
      return { error: "Indiquez une date de fin d'utilisation des crédits." };
    }
    usableUntil = requested;
    deactivatedAt = new Date().toISOString();
  } else if (!isActive) {
    usableUntil = existing?.credits_usable_until ?? null;
  }

  const { error: upsertError } = await adminClient.from("user_subscription").upsert({
    user_id: accountUserId,
    is_active: isActive,
    start_date: normalizedStart ?? existing?.start_date ?? null,
    monthly_credits: Number.isFinite(credits) ? credits : existing?.monthly_credits ?? 0,
    deactivated_at: isActive ? null : deactivatedAt,
    credits_usable_until: isActive ? null : usableUntil,
    updated_at: new Date().toISOString(),
    updated_by: adminUser.id,
  });

  if (upsertError) {
    return { error: upsertError.message };
  }

  const stampError = await stampSubscriptionCreditExpiry(
    adminClient,
    accountUserId,
    isActive ? null : usableUntil,
  );
  if (stampError) {
    return { error: stampError };
  }

  await syncUserSubscriptionCredits(adminClient, accountUserId);

  revalidatePath("/admin");
  revalidatePath(`/admin/users/${userId}`);
  revalidatePath(`/admin/users/${accountUserId}`);
  revalidatePath("/account");
  return { error: null };
}

function userDisplayName(user: {
  email?: string | null;
  user_metadata?: { first_name?: string; last_name?: string };
}) {
  const first = user.user_metadata?.first_name?.trim() ?? "";
  const last = user.user_metadata?.last_name?.trim() ?? "";
  const full = [first, last].filter(Boolean).join(" ");
  return full || user.email || "Utilisateur";
}

export async function getCommonPotDashboard() {
  await checkAdmin();
  const adminClient = getAdminClient();
  await syncAllDueSubscriptionCredits(adminClient);

  const { users, error: usersError } = await listAllAuthUsers(adminClient);
  if (usersError) {
    return { error: usersError, dashboard: null };
  }

  const usersById = new Map(
    users.map((user) => [
      user.id,
      {
        firstName: user.user_metadata?.first_name?.trim() || "",
        lastName: user.user_metadata?.last_name?.trim() || "",
        email: user.email ?? "",
        displayName: userDisplayName(user),
      },
    ]),
  );

  const { data: potRows, error: potError } = await fetchAllSupabaseRows<{
    user_id: string;
    amount: number | string | null;
    expires_at: string | null;
    created_at: string;
  }>(async ({ from, to }) => {
    const { data, error } = await adminClient
      .from("credit_common_pot")
      .select("user_id, amount, expires_at, created_at")
      .order("created_at", { ascending: false })
      .range(from, to);
    return { data, error };
  });

  if (potError) {
    return { error: potError, dashboard: null };
  }

  const { data: redistributionRows, error: redistributionError } =
    await fetchAllSupabaseRows<{
      id: string;
      beneficiary_user_id: string;
      amount: number | string | null;
      created_at: string;
    }>(async ({ from, to }) => {
      const { data, error } = await adminClient
        .from("credit_common_pot_redistribution")
        .select("id, beneficiary_user_id, amount, created_at")
        .order("created_at", { ascending: false })
        .range(from, to);
      return { data, error };
    });

  if (redistributionError) {
    return { error: redistributionError, dashboard: null };
  }

  const { data: depositRows, error: depositError } = await fetchAllSupabaseRows<{
    id: string;
    amount: number | string | null;
    created_by: string | null;
    created_at: string;
  }>(async ({ from, to }) => {
    const { data, error } = await adminClient
      .from("credit_common_pot_deposit")
      .select("id, amount, created_by, created_at")
      .order("created_at", { ascending: false })
      .range(from, to);
    return { data, error };
  });

  if (depositError) {
    return { error: depositError, dashboard: null };
  }

  const { data: expiryRows, error: expiryError } = await fetchAllSupabaseRows<{
    user_id: string;
    amount: number | string | null;
    payment_type: string;
  }>(async ({ from, to }) => {
    const { data, error } = await adminClient
      .from("credit")
      .select("user_id, amount, payment_type")
      .or(
        "payment_type.like.credit_expiry:%,payment_type.like.credit_common_pot:%,payment_type.like.subscription_expiry:%",
      )
      .order("id", { ascending: true })
      .range(from, to);
    return { data, error };
  });

  if (expiryError) {
    return { error: expiryError, dashboard: null };
  }

  const historyByUser = new Map<
    string,
    { expiredCredits: number; transferredCredits: number }
  >();

  const ensureHistory = (userId: string) => {
    const current = historyByUser.get(userId) ?? {
      expiredCredits: 0,
      transferredCredits: 0,
    };
    historyByUser.set(userId, current);
    return current;
  };

  for (const row of expiryRows) {
    const amount = Math.abs(toCreditAmount(row.amount));
    if (amount <= 0) continue;
    ensureHistory(row.user_id).expiredCredits += amount;
  }

  for (const row of potRows) {
    ensureHistory(row.user_id).transferredCredits += toCreditAmount(row.amount);
  }

  const recoveredCredits = potRows.reduce(
    (sum, row) => sum + toCreditAmount(row.amount),
    0,
  );
  const adminAddedCredits = depositRows.reduce(
    (sum, row) => sum + toCreditAmount(row.amount),
    0,
  );
  const redistributedCredits = redistributionRows.reduce(
    (sum, row) => sum + toCreditAmount(row.amount),
    0,
  );

  return {
    error: null,
    dashboard: {
      recoveredCredits,
      adminAddedCredits,
      redistributedCredits,
      availableCredits:
        recoveredCredits + adminAddedCredits - redistributedCredits,
      userHistory: [...historyByUser.entries()]
        .map(([userId, history]) => {
          const user = usersById.get(userId);
          return {
            userId,
            firstName: user?.firstName || "",
            lastName: user?.lastName || "",
            email: user?.email || "",
            displayName: user?.displayName || "Utilisateur",
            expiredCredits: history.expiredCredits,
            transferredCredits: history.transferredCredits,
          };
        })
        .sort((a, b) => b.expiredCredits - a.expiredCredits),
      redistributions: redistributionRows.map((row) => {
        const user = usersById.get(row.beneficiary_user_id);
        return {
          id: row.id,
          userId: row.beneficiary_user_id,
          firstName: user?.firstName || "",
          lastName: user?.lastName || "",
          email: user?.email || "",
          displayName: user?.displayName || "Utilisateur",
          amount: toCreditAmount(row.amount),
          createdAt: row.created_at,
        };
      }),
      adminDeposits: depositRows.map((row) => {
        const admin = row.created_by ? usersById.get(row.created_by) : null;
        return {
          id: row.id,
          amount: toCreditAmount(row.amount),
          createdAt: row.created_at,
          createdByName: admin?.displayName || "Admin",
        };
      }),
    },
  };
}

export async function listUsersForCommonPot() {
  await checkAdmin();
  const adminClient = getAdminClient();
  const { users, error } = await listAllAuthUsers(adminClient);
  if (error) {
    return { error, users: [] };
  }

  return {
    error: null,
    users: users.map((user) => ({
      id: user.id,
      email: user.email ?? "",
      firstName: user.user_metadata?.first_name?.trim() || "",
      lastName: user.user_metadata?.last_name?.trim() || "",
      displayName: userDisplayName(user),
    })),
  };
}

export async function reattributeCommonPotCredits({
  userId,
  amount,
}: {
  userId: string;
  amount: number;
}) {
  const adminUser = await checkAdmin();
  const adminClient = getAdminClient();
  const credits = Number(amount);

  if (!UUID_RE.test(userId)) {
    return { error: "Utilisateur invalide" };
  }
  if (!Number.isFinite(credits) || credits <= 0) {
    return { error: "Indiquez un nombre de crédits supérieur à 0." };
  }

  const accountUserId = await resolveAccountUserId(adminClient, userId);
  const { error } = await adminClient.rpc("reattribute_common_pot_credits", {
    p_beneficiary_user_id: accountUserId,
    p_amount: credits,
    p_admin_id: adminUser.id,
  });

  if (error) {
    return { error: error.message };
  }

  revalidatePath("/admin");
  revalidatePath(`/admin/users/${accountUserId}`);
  revalidatePath("/account");
  return { error: null };
}

export async function addCommonPotCredits({ amount }: { amount: number }) {
  const adminUser = await checkAdmin();
  const adminClient = getAdminClient();
  const credits = Number(amount);

  if (!Number.isFinite(credits) || credits <= 0) {
    return { error: "Indiquez un nombre de crédits supérieur à 0." };
  }

  const { error } = await adminClient.rpc("add_common_pot_credits", {
    p_amount: credits,
    p_admin_id: adminUser.id,
  });

  if (error) {
    return { error: error.message };
  }

  revalidatePath("/admin");
  return { error: null };
}
