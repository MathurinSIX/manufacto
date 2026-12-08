/**
 * Remove local duplicate rows that clutter the admin UI (junk auth users,
 * double registrations, repeated public visit signups).
 *
 * Usage:
 *   node scripts/cleanup-local-admin-duplicates.mjs
 */

import { createClient } from "@supabase/supabase-js";
import path from "node:path";
import { loadEnvFile } from "./lib/load-env.mjs";
import { assertLocalSupabaseUrl, withLocalPg } from "./lib/prod-pg.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");

async function main() {
  loadEnvFile(ENV_PATH);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  assertLocalSupabaseUrl(supabaseUrl);
  if (!serviceRoleKey) {
    console.error("Missing SUPABASE_SERVICE_ROLE_KEY");
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let page = 1;
  const junkUserIds = [];
  while (page < 100) {
    const { data, error } = await supabase.auth.admin.listUsers({ perPage: 200, page });
    if (error) throw error;
    for (const user of data.users) {
      const email = user.email ?? "";
      if (email.endsWith("@local.manufacto") || email.startsWith("migrated-")) {
        junkUserIds.push(user.id);
      }
    }
    if (data.users.length < 200) break;
    page++;
  }

  let deletedJunkUsers = 0;
  for (const userId of junkUserIds) {
    const { count: regCount } = await supabase
      .from("registration")
      .select("*", { count: "exact", head: true })
      .eq("user_id", userId);
    const { count: creditCount } = await supabase
      .from("credit")
      .select("*", { count: "exact", head: true })
      .eq("user_id", userId);
    if ((regCount ?? 0) > 0 || (creditCount ?? 0) > 0) continue;
    const { error } = await supabase.auth.admin.deleteUser(userId);
    if (error) throw error;
    deletedJunkUsers++;
  }

  const stats = await withLocalPg(async (client) => {
    const regDupes = await client.query(`
      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (
            PARTITION BY user_id, session_id
            ORDER BY created_at DESC, id DESC
          ) AS rn
        FROM registration
      )
      DELETE FROM registration r
      USING ranked
      WHERE r.id = ranked.id AND ranked.rn > 1
      RETURNING r.id
    `);

    const visitDupes = await client.query(`
      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (
            PARTITION BY
              session_id,
              lower(btrim(coalesce(name, ''))),
              lower(btrim(coalesce(phone, ''))),
              coalesce(participant_count, 1)
            ORDER BY created_at ASC, id ASC
          ) AS rn
        FROM public_session_subscription
      )
      DELETE FROM public_session_subscription v
      USING ranked
      WHERE v.id = ranked.id AND ranked.rn > 1
      RETURNING v.id
    `);

    const archivedPracticeOffers = await client.query(`
      WITH session_counts AS (
        SELECT a.id, a.name, a.type, COUNT(s.id)::int AS session_count
        FROM activity a
        LEFT JOIN session s ON s.activity_id = a.id
        WHERE a.deleted_at IS NULL
          AND a.type IN (
            'autonomie', 'autonomie_encadree', 'accompagnement', 'cuisson'
          )
        GROUP BY a.id, a.name, a.type
      ),
      ranked AS (
        SELECT
          id,
          session_count,
          ROW_NUMBER() OVER (
            PARTITION BY type, lower(btrim(name))
            ORDER BY session_count DESC, id
          ) AS rn
        FROM session_counts
      )
      UPDATE activity a
      SET deleted_at = NOW(), updated_at = NOW()
      FROM ranked r
      WHERE a.id = r.id
        AND r.rn > 1
        AND r.session_count = 0
      RETURNING a.id
    `);

    return {
      registrationsRemoved: regDupes.rowCount ?? 0,
      visitSignupsRemoved: visitDupes.rowCount ?? 0,
      archivedDuplicatePracticeOffers: archivedPracticeOffers.rowCount ?? 0,
    };
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        deletedJunkUsers,
        ...stats,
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