/**
 * Sync all activities from production Postgres into local Supabase.
 *
 * Usage:
 *   node scripts/sync-prod-activities-local.mjs
 */

import { createClient } from "@supabase/supabase-js";
import path from "node:path";
import { loadEnvFile } from "./lib/load-env.mjs";
import {
  assertLocalSupabaseUrl,
  upsertInBatches,
  withProdPg,
  queryProdJson,
} from "./lib/prod-pg.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");

const ACTIVITIES_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (
    SELECT
      id, name, nb_credits, type, price, description,
      created_at, updated_at, image_url, square_product_id,
      level, audience, deleted_at, discipline, image_urls,
      disciplines, duration_minutes
    FROM activity
    ORDER BY created_at
  ) t;
`.trim();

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

  const activities = await withProdPg(dbPassword, (client) =>
    queryProdJson(client, ACTIVITIES_SQL),
  );

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  await upsertInBatches(supabase, "activity", activities, { batchSize: 50 });

  const active = activities.filter((row) => row.deleted_at == null).length;
  console.log(
    `Synced ${activities.length} activities from production (${active} active).`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});