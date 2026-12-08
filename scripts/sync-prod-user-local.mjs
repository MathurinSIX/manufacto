/**
 * Sync one production auth user (profile, credits, registrations) into local Supabase
 * using the same user UUID as production.
 *
 * Usage:
 *   node scripts/sync-prod-user-local.mjs nafissa@manufacto-marseille.fr
 */

import { createClient } from "@supabase/supabase-js";
import crypto from "node:crypto";
import path from "node:path";
import { loadEnvFile } from "./lib/load-env.mjs";
import {
  assertLocalSupabaseUrl,
  upsertInBatches,
  withLocalPg,
  withProdPg,
} from "./lib/prod-pg.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");
const emailArg = process.argv[2]?.trim().toLowerCase();

if (!emailArg) {
  console.error("Usage: node scripts/sync-prod-user-local.mjs <email>");
  process.exit(1);
}

async function fetchProdUserBundle(client, email) {
  const userRes = await client.query(
    `SELECT
      u.id, u.instance_id, u.aud, u.role, u.email, u.encrypted_password,
      u.email_confirmed_at, u.invited_at, u.confirmation_token, u.recovery_token,
      u.email_change_token_new, u.email_change, u.last_sign_in_at,
      u.raw_app_meta_data, u.raw_user_meta_data, u.is_super_admin,
      u.created_at, u.updated_at, u.phone, u.phone_confirmed_at,
      u.is_sso_user, u.is_anonymous
    FROM auth.users u
    WHERE lower(u.email) = lower($1) AND u.deleted_at IS NULL
    LIMIT 1`,
    [email],
  );
  const user = userRes.rows[0];
  if (!user) throw new Error(`No production user for ${email}`);

  const profileRes = await client.query(`SELECT * FROM user_profile WHERE user_id = $1`, [
    user.id,
  ]);
  const creditsRes = await client.query(`SELECT * FROM credit WHERE user_id = $1`, [user.id]);
  const registrationsRes = await client.query(`SELECT * FROM registration WHERE user_id = $1`, [
    user.id,
  ]);
  const registrationIds = registrationsRes.rows.map((row) => row.id);
  let statuses = [];
  if (registrationIds.length > 0) {
    const statusRes = await client.query(
      `SELECT * FROM registration_status WHERE registration_id = ANY($1::uuid[])`,
      [registrationIds],
    );
    statuses = statusRes.rows;
  }

  return {
    user,
    profile: profileRes.rows[0] ?? null,
    credits: creditsRes.rows,
    registrations: registrationsRes.rows,
    statuses,
  };
}

async function importAuthUser(localClient, user, localInstanceId) {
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
}

async function clearLocalUserBookingData(localClient, userIds) {
  if (userIds.length === 0) return;
  await localClient.query(
    `DELETE FROM registration_status
     WHERE registration_id IN (
       SELECT id FROM registration WHERE user_id = ANY($1::uuid[])
     )`,
    [userIds],
  );
  await localClient.query(`DELETE FROM registration WHERE user_id = ANY($1::uuid[])`, [userIds]);
  await localClient.query(`DELETE FROM credit WHERE user_id = ANY($1::uuid[])`, [userIds]);
}

async function main() {
  loadEnvFile(ENV_PATH);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const dbPassword = process.env.SUPABASE_DB_PASSWORD;

  assertLocalSupabaseUrl(supabaseUrl);
  if (!serviceRoleKey || !dbPassword) {
    console.error("Missing SUPABASE_SERVICE_ROLE_KEY or SUPABASE_DB_PASSWORD");
    process.exit(1);
  }

  const bundle = await withProdPg(dbPassword, (client) =>
    fetchProdUserBundle(client, emailArg),
  );
  const prodUserId = bundle.user.id;
  const tempPassword = crypto.randomBytes(12).toString("base64url");

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let localConflictId = null;
  let page = 1;
  while (page < 100) {
    const { data, error } = await supabase.auth.admin.listUsers({ perPage: 200, page });
    if (error) throw error;
    for (const user of data.users) {
      if (user.email?.toLowerCase() === emailArg && user.id !== prodUserId) {
        localConflictId = user.id;
      }
    }
    if (data.users.length < 200) break;
    page++;
  }

  if (localConflictId) {
    const { error } = await supabase.auth.admin.updateUserById(localConflictId, {
      email: `migrated-${localConflictId.slice(0, 8)}@local.manufacto`,
      email_confirm: true,
    });
    if (error) throw error;
  }

  await withLocalPg(async (localClient) => {
    const { rows: instanceRows } = await localClient.query(
      `SELECT instance_id FROM auth.users WHERE instance_id IS NOT NULL LIMIT 1`,
    );
    const localInstanceId = instanceRows[0]?.instance_id;
    if (!localInstanceId) throw new Error("Local Supabase auth not initialized");

    await importAuthUser(localClient, bundle.user, localInstanceId);

    const purgeIds = [prodUserId];
    if (localConflictId) purgeIds.push(localConflictId);
    await clearLocalUserBookingData(localClient, purgeIds);
  });

  const appMeta = bundle.user.raw_app_meta_data ?? {};
  const { error: authUpdateError } = await supabase.auth.admin.updateUserById(prodUserId, {
    email: bundle.user.email,
    email_confirm: true,
    password: tempPassword,
    user_metadata: bundle.user.raw_user_meta_data ?? {},
    app_metadata: {
      ...appMeta,
      role: appMeta.role ?? undefined,
    },
  });
  if (authUpdateError) throw authUpdateError;

  const localSessionIds = await withLocalPg(async (localClient) => {
    const { rows } = await localClient.query(`SELECT id FROM session`);
    return new Set(rows.map((row) => row.id));
  });

  const creditIds = new Set(bundle.credits.map((row) => row.id));
  const registrations = bundle.registrations.filter((row) =>
    localSessionIds.has(row.session_id),
  );
  const registrationIds = new Set(registrations.map((row) => row.id));
  const statuses = bundle.statuses.filter(
    (row) =>
      registrationIds.has(row.registration_id) &&
      (!row.credit_id || creditIds.has(row.credit_id)),
  );

  if (bundle.credits.length > 0) {
    await upsertInBatches(supabase, "credit", bundle.credits);
  }
  if (registrations.length > 0) {
    await upsertInBatches(supabase, "registration", registrations);
  }
  if (statuses.length > 0) {
    await upsertInBatches(supabase, "registration_status", statuses);
  }
  if (bundle.profile) {
    const { error: profileError } = await supabase
      .from("user_profile")
      .upsert(bundle.profile, { onConflict: "user_id" });
    if (profileError) throw profileError;
  }

  const creditSum = bundle.credits.reduce((sum, row) => sum + Number(row.amount), 0);

  console.log(
    JSON.stringify(
      {
        ok: true,
        email: bundle.user.email,
        userId: prodUserId,
        role: appMeta.role ?? null,
        credits: creditSum,
        registrations: registrations.length,
        registrationsSkipped: bundle.registrations.length - registrations.length,
        tempPassword,
        formerLocalId: localConflictId,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});