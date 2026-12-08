/**
 * Sync registrations, credits, visit signups, and newsletter from production
 * into local Supabase (for admin tabs: today, users, courses, visits, newsletter).
 *
 * Requires local users/sessions to exist; imports prod auth users when missing.
 *
 * Usage:
 *   node scripts/sync-prod-bookings-local.mjs
 */

import { createClient } from "@supabase/supabase-js";
import path from "node:path";
import { loadEnvFile } from "./lib/load-env.mjs";
import {
  assertLocalSupabaseUrl,
  upsertInBatches,
  withLocalPg,
  withProdPg,
  queryProdJson,
} from "./lib/prod-pg.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");

const USER_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (
    SELECT DISTINCT ON (u.id)
      u.id,
      u.instance_id,
      u.aud,
      u.role,
      u.email,
      u.encrypted_password,
      u.email_confirmed_at,
      u.invited_at,
      u.confirmation_token,
      u.recovery_token,
      u.email_change_token_new,
      u.email_change,
      u.last_sign_in_at,
      u.raw_app_meta_data,
      u.raw_user_meta_data,
      u.is_super_admin,
      u.created_at,
      u.updated_at,
      u.phone,
      u.phone_confirmed_at,
      u.is_sso_user,
      u.is_anonymous
    FROM auth.users u
    WHERE u.deleted_at IS NULL
      AND u.id IN (
        SELECT user_id FROM registration
        UNION
        SELECT user_id FROM credit
      )
    ORDER BY u.id
  ) t;
`.trim();

const CREDIT_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (SELECT * FROM credit ORDER BY created_at) t;
`.trim();

const REGISTRATION_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (SELECT * FROM registration ORDER BY created_at) t;
`.trim();

const REGISTRATION_STATUS_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (SELECT * FROM registration_status ORDER BY created_at) t;
`.trim();

const PUBLIC_SIGNUP_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (SELECT * FROM public_session_subscription ORDER BY created_at) t;
`.trim();

const NEWSLETTER_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (SELECT * FROM newsletter_subscription ORDER BY created_at) t;
`.trim();

async function listLocalAuthUsers(supabase) {
  const byId = new Map();
  const byEmail = new Map();
  let page = 1;
  while (page < 100) {
    const { data, error } = await supabase.auth.admin.listUsers({
      perPage: 200,
      page,
    });
    if (error) throw error;
    for (const user of data.users) {
      byId.set(user.id, user);
      if (user.email) byEmail.set(user.email.toLowerCase(), user);
    }
    if (data.users.length < 200) break;
    page++;
  }
  return { byId, byEmail };
}

function resolveLocalUserId(prodUserId, prodEmail, { byId, byEmail }, remap) {
  if (byId.has(prodUserId)) return prodUserId;
  const email = prodEmail?.toLowerCase();
  if (email && byEmail.has(email)) {
    const localId = byEmail.get(email).id;
    remap.set(prodUserId, localId);
    return localId;
  }
  return prodUserId;
}

async function importProdUsers(localClient, prodUsers, { byEmail }) {
  const { rows: instanceRows } = await localClient.query(
    `SELECT instance_id FROM auth.users WHERE instance_id IS NOT NULL LIMIT 1`,
  );
  const localInstanceId = instanceRows[0]?.instance_id;
  if (!localInstanceId) {
    throw new Error("Local auth.users has no instance_id — is Supabase running?");
  }

  let imported = 0;
  let skippedEmailConflict = 0;

  for (const user of prodUsers) {
    const email = user.email?.toLowerCase();
    if (email && byEmail.has(email) && byEmail.get(email).id !== user.id) {
      skippedEmailConflict++;
      continue;
    }

    await localClient.query(
      `INSERT INTO auth.users (
        instance_id, id, aud, role, email, encrypted_password,
        email_confirmed_at, invited_at, confirmation_token, recovery_token,
        email_change_token_new, email_change, last_sign_in_at,
        raw_app_meta_data, raw_user_meta_data, is_super_admin,
        created_at, updated_at, phone, phone_confirmed_at,
        is_sso_user, is_anonymous
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22
      )
      ON CONFLICT (id) DO UPDATE SET
        email = EXCLUDED.email,
        email_confirmed_at = EXCLUDED.email_confirmed_at,
        raw_app_meta_data = EXCLUDED.raw_app_meta_data,
        raw_user_meta_data = EXCLUDED.raw_user_meta_data,
        updated_at = EXCLUDED.updated_at`,
      [
        user.instance_id ?? localInstanceId,
        user.id,
        user.aud ?? "authenticated",
        user.role ?? "authenticated",
        user.email,
        user.encrypted_password,
        user.email_confirmed_at,
        user.invited_at,
        user.confirmation_token,
        user.recovery_token,
        user.email_change_token_new,
        user.email_change,
        user.last_sign_in_at,
        user.raw_app_meta_data,
        user.raw_user_meta_data,
        user.is_super_admin,
        user.created_at,
        user.updated_at,
        user.phone,
        user.phone_confirmed_at,
        user.is_sso_user ?? false,
        user.is_anonymous ?? false,
      ],
    );
    imported++;
  }

  return { imported, skippedEmailConflict };
}

async function main() {
  loadEnvFile(ENV_PATH);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const dbPassword = process.env.SUPABASE_DB_PASSWORD;

  assertLocalSupabaseUrl(supabaseUrl);
  if (!serviceRoleKey) {
    console.error("Missing SUPABASE_SERVICE_ROLE_KEY in .env");
    process.exit(1);
  }
  if (!dbPassword) {
    console.error("Missing SUPABASE_DB_PASSWORD in .env");
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { byId, byEmail } = await listLocalAuthUsers(supabase);

  const prodUsers = await withProdPg(dbPassword, (client) =>
    queryProdJson(client, USER_SQL),
  );

  const importStats = await withLocalPg((localClient) =>
    importProdUsers(localClient, prodUsers, { byEmail }),
  );

  const { byId: byIdAfter, byEmail: byEmailAfter } = await listLocalAuthUsers(supabase);
  const prodIdToEmail = new Map(
    prodUsers.map((u) => [u.id, u.email?.toLowerCase() ?? ""]),
  );
  const userRemap = new Map();

  function mapUserId(prodUserId) {
    if (byIdAfter.has(prodUserId)) return prodUserId;
    const email = prodIdToEmail.get(prodUserId);
    const resolved = resolveLocalUserId(
      prodUserId,
      email,
      { byId: byIdAfter, byEmail: byEmailAfter },
      userRemap,
    );
    if (resolved && byIdAfter.has(resolved)) return resolved;
    if (email && byEmailAfter.has(email)) return byEmailAfter.get(email).id;
    return null;
  }

  const localSessionIds = await withLocalPg(async (localClient) => {
    const { rows } = await localClient.query(`SELECT id FROM session`);
    return new Set(rows.map((row) => row.id));
  });

  const [prodCredits, prodRegistrations, prodStatuses, prodSignups, prodNewsletter] =
    await withProdPg(dbPassword, async (client) => [
      await queryProdJson(client, CREDIT_SQL),
      await queryProdJson(client, REGISTRATION_SQL),
      await queryProdJson(client, REGISTRATION_STATUS_SQL),
      await queryProdJson(client, PUBLIC_SIGNUP_SQL),
      await queryProdJson(client, NEWSLETTER_SQL),
    ]);


  const credits = [];
  let skippedCredits = 0;
  for (const row of prodCredits) {
    const userId = mapUserId(row.user_id);
    if (!userId) {
      skippedCredits++;
      continue;
    }
    credits.push({ ...row, user_id: userId });
  }

  const syncedCreditIds = new Set(credits.map((row) => row.id));

  const registrations = [];
  let skippedRegistrations = 0;
  for (const row of prodRegistrations) {
    if (!localSessionIds.has(row.session_id)) {
      skippedRegistrations++;
      continue;
    }
    const userId = mapUserId(row.user_id);
    if (!userId) {
      skippedRegistrations++;
      continue;
    }
    registrations.push({ ...row, user_id: userId });
  }

  const registrationIdSet = new Set(registrations.map((row) => row.id));

  const statuses = [];
  let skippedStatuses = 0;
  for (const row of prodStatuses) {
    if (!registrationIdSet.has(row.registration_id)) {
      skippedStatuses++;
      continue;
    }
    if (row.credit_id && !syncedCreditIds.has(row.credit_id)) {
      skippedStatuses++;
      continue;
    }
    statuses.push(row);
  }

  const signups = prodSignups.filter((row) => localSessionIds.has(row.session_id));

  if (credits.length > 0) await upsertInBatches(supabase, "credit", credits);
  if (registrations.length > 0) {
    await upsertInBatches(supabase, "registration", registrations);
  }
  if (statuses.length > 0) {
    await upsertInBatches(supabase, "registration_status", statuses);
  }
  if (signups.length > 0) {
    await upsertInBatches(supabase, "public_session_subscription", signups);
  }
  if (prodNewsletter.length > 0) {
    await upsertInBatches(supabase, "newsletter_subscription", prodNewsletter);
  }

  console.log(
    `Auth users: imported/updated ${importStats.imported}, email remap conflicts skipped ${importStats.skippedEmailConflict}, id remap ${userRemap.size}.`,
  );
  console.log(
    `Synced credits ${credits.length}/${prodCredits.length} (skipped ${skippedCredits}).`,
  );
  console.log(
    `Synced registrations ${registrations.length}/${prodRegistrations.length} (skipped ${skippedRegistrations}).`,
  );
  console.log(
    `Synced registration_status ${statuses.length}/${prodStatuses.length} (skipped ${skippedStatuses}).`,
  );
  console.log(
    `Synced visit signups ${signups.length}/${prodSignups.length}, newsletter ${prodNewsletter.length}.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});