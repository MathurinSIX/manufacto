/**
 * Sync course sessions from production Postgres into local Supabase.
 *
 * Uses the Supabase session pooler (IPv4) with SUPABASE_DB_PASSWORD from .env.
 *
 * Usage:
 *   node scripts/sync-prod-sessions-local.mjs
 *
 * Optional env:
 *   PROD_SUPABASE_PROJECT_REF=smtlyudqsfqvrxtzzwea
 *   PROD_SUPABASE_POOLER_HOST=aws-1-eu-west-3.pooler.supabase.com
 *   PROD_SUPABASE_POOLER_PORT=5432
 */

import { createClient } from "@supabase/supabase-js";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { loadEnvFile } from "./lib/load-env.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");

const PROD_PROJECT_REF =
  process.env.PROD_SUPABASE_PROJECT_REF ?? "smtlyudqsfqvrxtzzwea";
const PROD_POOLER_HOST =
  process.env.PROD_SUPABASE_POOLER_HOST ?? "aws-1-eu-west-3.pooler.supabase.com";
const PROD_POOLER_PORT = process.env.PROD_SUPABASE_POOLER_PORT ?? "5432";

const SESSION_UPSERT_BATCH = 100;
const ID_CHUNK_SIZE = 80;

function chunkArray(values, size) {
  const chunks = [];
  for (let offset = 0; offset < values.length; offset += size) {
    chunks.push(values.slice(offset, offset + size));
  }
  return chunks;
}

function assertLocalSupabaseUrl(url) {
  if (!url?.includes("127.0.0.1") && !url?.includes("localhost")) {
    console.error(
      "Refusing to run: NEXT_PUBLIC_SUPABASE_URL does not look like local Supabase.",
    );
    process.exit(1);
  }
}

const PROD_SESSIONS_SQL = `
  SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
  FROM (
    SELECT
      s.id,
      s.activity_id,
      s.start_ts,
      s.end_ts,
      s.max_registrations,
      s.session_group_id,
      s.created_at,
      s.updated_at
    FROM session s
    INNER JOIN activity a ON a.id = s.activity_id
    WHERE a.deleted_at IS NULL
    ORDER BY s.start_ts
  ) t;
`.trim();

function prodPgConnectionString(dbPassword) {
  const user = `postgres.${PROD_PROJECT_REF}`;
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(dbPassword)}@${PROD_POOLER_HOST}:${PROD_POOLER_PORT}/postgres`;
}

function prodPgClientConfig(dbPassword) {
  return {
    user: `postgres.${PROD_PROJECT_REF}`,
    password: dbPassword,
    host: PROD_POOLER_HOST,
    port: Number(PROD_POOLER_PORT),
    database: "postgres",
    ssl: { rejectUnauthorized: false },
  };
}

async function fetchProdCourseSessionsViaPg(dbPassword) {
  const { Client } = await import("pg");
  const client = new Client(prodPgClientConfig(dbPassword));
  await client.connect();
  try {
    const { rows } = await client.query(PROD_SESSIONS_SQL);
    const json = rows[0]?.json_agg ?? rows[0]?.coalesce;
    if (json == null) return [];
    return typeof json === "string" ? JSON.parse(json) : json;
  } finally {
    await client.end();
  }
}

function fetchProdCourseSessionsViaDockerPsql(dbPassword) {
  const connection = prodPgConnectionString(dbPassword);
  const stdout = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "postgres:15-alpine",
      "psql",
      connection,
      "-t",
      "-A",
      "-c",
      PROD_SESSIONS_SQL,
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );

  const jsonText = stdout.trim();
  if (!jsonText) {
    return [];
  }
  return JSON.parse(jsonText);
}

async function fetchProdCourseSessionsFromPostgres(dbPassword) {
  try {
    return await fetchProdCourseSessionsViaPg(dbPassword);
  } catch (pgError) {
    const canDocker = (() => {
      try {
        execFileSync("docker", ["--version"], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    })();
    if (!canDocker) {
      throw pgError;
    }
    return fetchProdCourseSessionsViaDockerPsql(dbPassword);
  }
}

async function upsertInBatches(supabase, rows) {
  for (let offset = 0; offset < rows.length; offset += SESSION_UPSERT_BATCH) {
    const batch = rows.slice(offset, offset + SESSION_UPSERT_BATCH);
    const { error } = await supabase.from("session").upsert(batch, {
      onConflict: "id",
    });
    if (error) {
      throw error;
    }
  }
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
    console.error("Missing SUPABASE_DB_PASSWORD in .env (production DB password).");
    process.exit(1);
  }

  const prodSessions = await fetchProdCourseSessionsFromPostgres(dbPassword);
  if (prodSessions.length === 0) {
    throw new Error("No sessions returned from production.");
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: localActivities, error: localActivitiesError } = await supabase
    .from("activity")
    .select("id")
    .is("deleted_at", null);
  if (localActivitiesError) throw localActivitiesError;

  const localActivityIds = new Set((localActivities ?? []).map((row) => row.id));
  const sessions = prodSessions.filter((row) =>
    localActivityIds.has(row.activity_id),
  );

  const prodSessionIds = new Set(sessions.map((row) => row.id));

  const { data: localSessions, error: localSessionsError } = await supabase
    .from("session")
    .select("id, activity:activity_id!inner(deleted_at)")
    .is("activity.deleted_at", null);
  if (localSessionsError) throw localSessionsError;

  const staleSessionIds = (localSessions ?? [])
    .map((row) => row.id)
    .filter((id) => !prodSessionIds.has(id));

  if (staleSessionIds.length > 0) {
    const blockedIds = new Set();
    for (const chunk of chunkArray(staleSessionIds, ID_CHUNK_SIZE)) {
      const { data: blocked, error: blockedError } = await supabase
        .from("registration")
        .select("session_id")
        .in("session_id", chunk);
      if (blockedError) throw blockedError;
      for (const row of blocked ?? []) blockedIds.add(row.session_id);
    }
    const deletable = staleSessionIds.filter((id) => !blockedIds.has(id));

    for (const chunk of chunkArray(deletable, ID_CHUNK_SIZE)) {
      const { error: deleteError } = await supabase.from("session").delete().in("id", chunk);
      if (deleteError) throw deleteError;
    }

    if (staleSessionIds.length - deletable.length > 0) {
      console.warn(
        `Skipped deleting ${staleSessionIds.length - deletable.length} local session(s) with registrations.`,
      );
    }
  }

  await upsertInBatches(supabase, sessions);

  const upcoming = sessions.filter(
    (row) =>
      new Date(row.start_ts).getTime() >= Date.now() - 15 * 60 * 1000,
  ).length;

  console.log(
    `Synced ${sessions.length} sessions from production (${upcoming} upcoming).`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});