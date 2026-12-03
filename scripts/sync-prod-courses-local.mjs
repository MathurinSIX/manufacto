/**
 * Sync the public course catalogue from manufacto-marseille.fr into local Supabase.
 *
 * Usage (local Supabase + .env with service role):
 *   node scripts/sync-prod-courses-local.mjs
 *
 * Optional env:
 *   PROD_COURSES_URL=https://manufacto-marseille.fr/cours
 */

import { createClient } from "@supabase/supabase-js";
import path from "node:path";
import { loadEnvFile } from "./lib/load-env.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");
const PROD_COURSES_URL =
  process.env.PROD_COURSES_URL ?? "https://manufacto-marseille.fr/cours";

function decodeRscString(value) {
  return value
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function disciplineKey(label) {
  if (!label) return null;
  return label
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseCoursesFromListingHtml(html) {
  const chunks = html.split('\\"id\\":\\"');
  const courses = [];

  for (const chunk of chunks.slice(1)) {
    const id = chunk.slice(0, 36);
    if (!/^[0-9a-f-]{36}$/i.test(id)) continue;

    const grabString = (key) => {
      const re = new RegExp(
        `\\\\"${key}\\\\":\\\\"((?:\\\\\\\\.|[^"\\\\])*)\\\\"`,
      );
      const match = chunk.match(re);
      return match ? decodeRscString(match[1]) : null;
    };

    const grabNullableNumber = (key) => {
      const re = new RegExp(`\\\\"${key}\\\\":(null|\\d+)`);
      const match = chunk.match(re);
      if (!match) return null;
      return match[1] === "null" ? null : Number(match[1]);
    };

    const title = grabString("title");
    if (!title || /^\d+\s+cours\s*\//i.test(title)) continue;

    const disciplineLabel = grabString("discipline");
    const imagesMatch = chunk.match(/\\"images\\":\[([^\]]*)\]/);
    const images = imagesMatch
      ? [...imagesMatch[1].matchAll(/\\"((?:\\\\.|[^"\\])*)\\"/g)].map((m) =>
          decodeRscString(m[1]),
        )
      : [];

    courses.push({
      id,
      name: title,
      description: grabString("description") ?? "",
      image_url: grabString("image"),
      image_urls: images,
      price: grabNullableNumber("price"),
      nb_credits: grabNullableNumber("credits"),
      square_product_id: grabString("squareProductId"),
      level: grabString("level"),
      audience: grabString("audience"),
      duration_minutes: grabNullableNumber("durationMinutes"),
      discipline: disciplineKey(disciplineLabel),
      disciplines: [disciplineKey(disciplineLabel)].filter(Boolean),
    });
  }

  const byId = new Map();
  for (const course of courses) {
    byId.set(course.id, course);
  }
  return [...byId.values()];
}

async function main() {
  loadEnvFile(ENV_PATH);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl?.includes("127.0.0.1") && !supabaseUrl?.includes("localhost")) {
    console.error(
      "Refusing to run: NEXT_PUBLIC_SUPABASE_URL does not look like local Supabase.",
    );
    process.exit(1);
  }
  if (!serviceRoleKey) {
    console.error("Missing SUPABASE_SERVICE_ROLE_KEY in .env");
    process.exit(1);
  }

  const listingResponse = await fetch(PROD_COURSES_URL, {
    headers: { "user-agent": "manufacto-local-sync/1.0" },
  });
  if (!listingResponse.ok) {
    throw new Error(`Failed to fetch ${PROD_COURSES_URL}: ${listingResponse.status}`);
  }

  const html = await listingResponse.text();
  const prodCourses = parseCoursesFromListingHtml(html);
  if (prodCourses.length === 0) {
    throw new Error("No courses parsed from production listing.");
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: localCourses, error: localError } = await supabase
    .from("activity")
    .select("id")
    .eq("type", "cours");
  if (localError) throw localError;

  const prodIds = new Set(prodCourses.map((course) => course.id));
  const staleIds = (localCourses ?? [])
    .map((row) => row.id)
    .filter((id) => !prodIds.has(id));

  if (staleIds.length > 0) {
    const { error: deleteSessionsError } = await supabase
      .from("session")
      .delete()
      .in("activity_id", staleIds);
    if (deleteSessionsError) throw deleteSessionsError;

    const { error: softDeleteError } = await supabase
      .from("activity")
      .update({ deleted_at: new Date().toISOString() })
      .in("id", staleIds);
    if (softDeleteError) throw softDeleteError;
  }

  const rows = prodCourses.map((course) => ({
    id: course.id,
    name: course.name,
    type: "cours",
    description: course.description,
    price: course.price,
    nb_credits: course.nb_credits,
    image_url: course.image_url,
    image_urls: course.image_urls,
    square_product_id: course.square_product_id,
    level: course.level,
    audience: course.audience,
    duration_minutes: course.duration_minutes,
    discipline: course.discipline,
    disciplines: course.disciplines,
    deleted_at: null,
    updated_at: new Date().toISOString(),
  }));

  const { error: upsertError } = await supabase.from("activity").upsert(rows, {
    onConflict: "id",
  });
  if (upsertError) throw upsertError;

  console.log(
    `Synced ${prodCourses.length} courses from production; archived ${staleIds.length} local-only courses.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});