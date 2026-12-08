type ActivityWithSessions = {
  id: string;
  name: string;
  type: string | null;
  sessionsByDate?: Array<{ sessions?: unknown[] }>;
};

export function countAdminActivitySessions(activity: ActivityWithSessions): number {
  return (activity.sessionsByDate ?? []).reduce(
    (total, day) => total + (day.sessions?.length ?? 0),
    0,
  );
}

/** One row per (type, name) — keeps the activity that owns the production sessions. */
export function dedupePracticeActivitiesByName<T extends ActivityWithSessions>(
  activities: T[],
): T[] {
  const groups = new Map<string, T[]>();

  for (const activity of activities) {
    const key = `${activity.type ?? ""}::${activity.name.trim().toLowerCase()}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(activity);
    groups.set(key, bucket);
  }

  const deduped: T[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      deduped.push(group[0]);
      continue;
    }

    group.sort(
      (left, right) =>
        countAdminActivitySessions(right) - countAdminActivitySessions(left) ||
        left.id.localeCompare(right.id),
    );
    deduped.push(group[0]);
  }

  return deduped.sort((left, right) => left.name.localeCompare(right.name, "fr"));
}