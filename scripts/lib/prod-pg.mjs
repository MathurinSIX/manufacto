import { execFileSync } from "node:child_process";

export const PROD_PROJECT_REF =
  process.env.PROD_SUPABASE_PROJECT_REF ?? "smtlyudqsfqvrxtzzwea";
export const PROD_POOLER_HOST =
  process.env.PROD_SUPABASE_POOLER_HOST ?? "aws-1-eu-west-3.pooler.supabase.com";
export const PROD_POOLER_PORT = process.env.PROD_SUPABASE_POOLER_PORT ?? "5432";

export const LOCAL_DB_URL =
  process.env.LOCAL_SUPABASE_DB_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

export function assertLocalSupabaseUrl(url) {
  if (!url?.includes("127.0.0.1") && !url?.includes("localhost")) {
    console.error(
      "Refusing to run: NEXT_PUBLIC_SUPABASE_URL does not look like local Supabase.",
    );
    process.exit(1);
  }
}

export function prodPgClientConfig(dbPassword) {
  return {
    user: `postgres.${PROD_PROJECT_REF}`,
    password: dbPassword,
    host: PROD_POOLER_HOST,
    port: Number(PROD_POOLER_PORT),
    database: "postgres",
    ssl: { rejectUnauthorized: false },
  };
}

export async function withProdPg(dbPassword, fn) {
  const { Client } = await import("pg");
  const client = new Client(prodPgClientConfig(dbPassword));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export async function withLocalPg(fn) {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: LOCAL_DB_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export async function queryProdJson(client, sql) {
  const { rows } = await client.query(sql);
  const json = rows[0]?.json_agg ?? rows[0]?.coalesce ?? rows[0]?.row_to_json;
  const firstKey = rows[0] ? Object.values(rows[0])[0] : null;
  const payload = json ?? firstKey;
  if (payload == null) return [];
  return typeof payload === "string" ? JSON.parse(payload) : payload;
}

export function dockerPgAvailable() {
  try {
    execFileSync("docker", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export async function upsertInBatches(supabase, table, rows, { onConflict = "id", batchSize = 200 } = {}) {
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const { error } = await supabase.from(table).upsert(batch, { onConflict });
    if (error) throw error;
  }
}