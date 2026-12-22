import type { SupabaseClient } from "@supabase/supabase-js";

import { inferPracticeDiscipline } from "@/lib/course-disciplines";
import {
  bookableSeriesParts,
  listSeriesSessions,
} from "@/lib/course-session-series";
import { getPracticeHourlyCounts } from "@/lib/practice-capacity";

export const CERAMIQUE_COURSE_MIRROR_PAYMENT = "ceramique_course_mirror";

const NO_ENCADREE_SLOT_ERROR =
  "Aucun créneau d'autonomie encadrée céramique n'est ouvert pour toute la durée de ce cours.";
const ENCADREE_FULL_ERROR =
  "Le créneau d'autonomie encadrée céramique est complet sur la durée de ce cours.";
const MIRROR_FAILED_ERROR =
  "La réservation en autonomie encadrée liée à ce cours n'a pas pu être enregistrée.";

export type CeramiqueCourseWindow = {
  start: Date;
  end: Date;
};

export type CeramiqueCourseRegistrationRef = {
  id: string;
  sessionId: string;
  start: Date;
  end: Date;
};

type ActivityLike = {
  type?: string | null;
  name?: string | null;
  discipline?: string | null;
};

type EncadreeSession = {
  id: string;
  start_ts: string;
  end_ts: string;
  max_registrations: number | null;
};

type EncadreeRegistration = {
  id: string;
  user_id: string;
  reserved_start_ts: string | null;
  reserved_end_ts: string | null;
  participant_count: number | null;
};

export function ceramiqueCourseMirrorPaymentType(courseRegistrationId: string) {
  return `${CERAMIQUE_COURSE_MIRROR_PAYMENT}:${courseRegistrationId}`;
}

export function isCeramiqueCourseMirrorPayment(
  paymentType: string | null | undefined,
) {
  return Boolean(
    paymentType?.startsWith(`${CERAMIQUE_COURSE_MIRROR_PAYMENT}:`),
  );
}

export function courseRegistrationIdFromCeramiqueMirror(
  paymentType: string | null | undefined,
) {
  if (!isCeramiqueCourseMirrorPayment(paymentType) || !paymentType) {
    return null;
  }
  const courseRegistrationId = paymentType
    .slice(`${CERAMIQUE_COURSE_MIRROR_PAYMENT}:`.length)
    .trim();
  return courseRegistrationId.length > 0 ? courseRegistrationId : null;
}

export function isCeramiqueCourseActivity(activity: ActivityLike | null | undefined) {
  if (!activity || activity.type !== "cours") {
    return false;
  }
  return inferPracticeDiscipline(activity.name ?? "", activity.discipline) === "ceramique";
}

function getLatestActiveRegistrationIds(
  registrationIds: string[],
  statuses: { registration_id: string; status: string; created_at: string }[] | null,
) {
  const active = new Set<string>();
  const seen = new Set<string>();

  for (const status of statuses ?? []) {
    if (seen.has(status.registration_id)) {
      continue;
    }
    seen.add(status.registration_id);
    if (status.status !== "CANCELLED") {
      active.add(status.registration_id);
    }
  }

  for (const id of registrationIds) {
    if (!seen.has(id)) {
      active.add(id);
    }
  }

  return active;
}

async function findCeramiqueEncadreeActivityId(
  supabase: SupabaseClient,
): Promise<string | null> {
  const { data: activities, error } = await supabase
    .from("activity")
    .select("id, name, discipline")
    .eq("type", "autonomie_encadree")
    .is("deleted_at", null);

  if (error) {
    console.error("ceramiqueCourseMirror: failed to list encadree activities", error);
    return null;
  }

  for (const activity of activities ?? []) {
    const resolved = inferPracticeDiscipline(activity.name ?? "", activity.discipline);
    if (resolved === "ceramique") {
      return activity.id;
    }
  }

  return null;
}

async function loadOverlappingEncadreeSessions(
  supabase: SupabaseClient,
  activityId: string,
  windowStart: Date,
  windowEnd: Date,
): Promise<EncadreeSession[] | null> {
  const { data: sessions, error } = await supabase
    .from("session")
    .select("id, start_ts, end_ts, max_registrations")
    .eq("activity_id", activityId)
    .lt("start_ts", windowEnd.toISOString())
    .gt("end_ts", windowStart.toISOString())
    .order("start_ts", { ascending: true });

  if (error) {
    console.error("ceramiqueCourseMirror: session lookup failed", error);
    return null;
  }

  return sessions ?? [];
}

function sessionsCoverWindow(
  sessions: EncadreeSession[],
  windowStart: Date,
  windowEnd: Date,
) {
  let cursor = windowStart.getTime();
  const endMs = windowEnd.getTime();

  for (const session of sessions) {
    const sessionStart = new Date(session.start_ts).getTime();
    const sessionEnd = new Date(session.end_ts).getTime();
    if (sessionEnd <= cursor) {
      continue;
    }
    if (sessionStart > cursor) {
      return false;
    }
    cursor = Math.max(cursor, sessionEnd);
    if (cursor >= endMs) {
      return true;
    }
  }

  return cursor >= endMs;
}

function reservedWindowForSession(
  session: EncadreeSession,
  courseStart: Date,
  courseEnd: Date,
) {
  const sessionStart = new Date(session.start_ts);
  const sessionEnd = new Date(session.end_ts);
  const reservedStart =
    courseStart.getTime() > sessionStart.getTime() ? courseStart : sessionStart;
  const reservedEnd =
    courseEnd.getTime() < sessionEnd.getTime() ? courseEnd : sessionEnd;
  return { reservedStart, reservedEnd };
}

async function loadActiveEncadreeRegistrations(
  supabase: SupabaseClient,
  sessionId: string,
): Promise<EncadreeRegistration[] | null> {
  const { data: registrations, error: registrationsError } = await supabase
    .from("registration")
    .select("id, user_id, reserved_start_ts, reserved_end_ts, participant_count")
    .eq("session_id", sessionId);

  if (registrationsError) {
    console.error("ceramiqueCourseMirror: registration load failed", registrationsError);
    return null;
  }

  const registrationIds = registrations?.map((row) => row.id) ?? [];
  const { data: statuses, error: statusesError } = registrationIds.length
    ? await supabase
        .from("registration_status")
        .select("registration_id, status, created_at")
        .in("registration_id", registrationIds)
        .order("created_at", { ascending: false })
    : { data: [], error: null };

  if (statusesError) {
    console.error("ceramiqueCourseMirror: status load failed", statusesError);
    return null;
  }

  const activeIds = getLatestActiveRegistrationIds(
    registrationIds,
    statuses ?? [],
  );
  return registrations?.filter((row) => activeIds.has(row.id)) ?? [];
}

function hasOverlappingOwnRegistration(
  activeRegistrations: EncadreeRegistration[],
  userId: string,
  windowStart: Date,
  windowEnd: Date,
) {
  return activeRegistrations.some((registration) => {
    if (registration.user_id !== userId) {
      return false;
    }
    if (!registration.reserved_start_ts || !registration.reserved_end_ts) {
      return true;
    }
    const registrationStart = new Date(registration.reserved_start_ts).getTime();
    const registrationEnd = new Date(registration.reserved_end_ts).getTime();
    return (
      registrationStart < windowEnd.getTime() &&
      registrationEnd > windowStart.getTime()
    );
  });
}

function sessionHasCapacity(
  session: EncadreeSession,
  activeRegistrations: EncadreeRegistration[],
  reservedStart: Date,
  reservedEnd: Date,
  participantCount: number,
  plannedCount: number,
) {
  if (session.max_registrations === null) {
    return true;
  }

  const counts = getPracticeHourlyCounts(
    reservedStart,
    reservedEnd,
    activeRegistrations.map((registration) => ({
      reservedStartTs: registration.reserved_start_ts,
      reservedEndTs: registration.reserved_end_ts,
      participantCount: registration.participant_count,
    })),
  );

  return Array.from(counts.values()).every(
    (count) => count + plannedCount + participantCount <= session.max_registrations!,
  );
}

async function resolveCourseWindowsForSession(
  supabase: SupabaseClient,
  sessionId: string,
): Promise<{ windows: CeramiqueCourseWindow[]; error: string | null }> {
  const { data: session, error } = await supabase
    .from("session")
    .select("id, start_ts, end_ts, max_registrations, session_group_id")
    .eq("id", sessionId)
    .maybeSingle();

  if (error || !session) {
    return { windows: [], error: "Session introuvable" };
  }

  if (!session.session_group_id) {
    return {
      windows: [
        {
          start: new Date(session.start_ts),
          end: new Date(session.end_ts),
        },
      ],
      error: null,
    };
  }

  const grouped = await listSeriesSessions(supabase, session.session_group_id);
  if (grouped.error || grouped.sessions.length === 0) {
    return { windows: [], error: "Impossible de charger les dates de cette session" };
  }

  const bookable = bookableSeriesParts(grouped.sessions, session.id);
  if (bookable.error) {
    return { windows: [], error: bookable.error };
  }

  return {
    windows: bookable.parts.map((part) => ({
      start: new Date(part.start_ts),
      end: new Date(part.end_ts),
    })),
    error: null,
  };
}

export async function assertCeramiqueCourseEncadreeAvailable(
  supabase: SupabaseClient,
  {
    userId,
    activity,
    windows,
    participantCount,
  }: {
    userId: string;
    activity: ActivityLike | null | undefined;
    windows: CeramiqueCourseWindow[];
    participantCount: number;
  },
): Promise<string | null> {
  if (!isCeramiqueCourseActivity(activity)) {
    return null;
  }

  const encadreeActivityId = await findCeramiqueEncadreeActivityId(supabase);
  if (!encadreeActivityId) {
    return NO_ENCADREE_SLOT_ERROR;
  }

  const plannedBySession = new Map<string, number>();

  for (const window of windows) {
    if (
      Number.isNaN(window.start.getTime()) ||
      Number.isNaN(window.end.getTime()) ||
      window.end.getTime() <= window.start.getTime()
    ) {
      return NO_ENCADREE_SLOT_ERROR;
    }

    const sessions = await loadOverlappingEncadreeSessions(
      supabase,
      encadreeActivityId,
      window.start,
      window.end,
    );
    if (!sessions || !sessionsCoverWindow(sessions, window.start, window.end)) {
      return NO_ENCADREE_SLOT_ERROR;
    }

    for (const session of sessions) {
      const { reservedStart, reservedEnd } = reservedWindowForSession(
        session,
        window.start,
        window.end,
      );
      if (reservedEnd.getTime() <= reservedStart.getTime()) {
        continue;
      }

      const activeRegistrations = await loadActiveEncadreeRegistrations(
        supabase,
        session.id,
      );
      if (!activeRegistrations) {
        return "Impossible de vérifier les créneaux d'autonomie encadrée.";
      }

      if (
        hasOverlappingOwnRegistration(
          activeRegistrations,
          userId,
          reservedStart,
          reservedEnd,
        )
      ) {
        continue;
      }

      const plannedCount = plannedBySession.get(session.id) ?? 0;
      if (
        !sessionHasCapacity(
          session,
          activeRegistrations,
          reservedStart,
          reservedEnd,
          participantCount,
          plannedCount,
        )
      ) {
        return ENCADREE_FULL_ERROR;
      }

      plannedBySession.set(session.id, plannedCount + participantCount);
    }
  }

  return null;
}

export async function assertCeramiqueCourseEncadreeForSession(
  supabase: SupabaseClient,
  {
    sessionId,
    userId,
    participantCount,
  }: {
    sessionId: string;
    userId: string;
    participantCount: number;
  },
): Promise<string | null> {
  const { data: session, error } = await supabase
    .from("session")
    .select("id, activity:activity_id(type, name, discipline)")
    .eq("id", sessionId)
    .maybeSingle();

  if (error || !session) {
    return "Session introuvable";
  }

  const activity = Array.isArray(session.activity)
    ? session.activity[0]
    : session.activity;

  if (!isCeramiqueCourseActivity(activity)) {
    return null;
  }

  const resolved = await resolveCourseWindowsForSession(supabase, sessionId);
  if (resolved.error) {
    return resolved.error;
  }

  return assertCeramiqueCourseEncadreeAvailable(supabase, {
    userId,
    activity,
    windows: resolved.windows,
    participantCount,
  });
}

async function insertCeramiqueCourseMirrorsForWindow(
  supabase: SupabaseClient,
  {
    userId,
    courseRegistrationId,
    window,
    participantCount,
    participantNames,
    participantEmails,
  }: {
    userId: string;
    courseRegistrationId: string;
    window: CeramiqueCourseWindow;
    participantCount: number;
    participantNames: string[];
    participantEmails: string[];
  },
): Promise<string | null> {
  const encadreeActivityId = await findCeramiqueEncadreeActivityId(supabase);
  if (!encadreeActivityId) {
    return NO_ENCADREE_SLOT_ERROR;
  }

  const sessions = await loadOverlappingEncadreeSessions(
    supabase,
    encadreeActivityId,
    window.start,
    window.end,
  );
  if (!sessions || !sessionsCoverWindow(sessions, window.start, window.end)) {
    return NO_ENCADREE_SLOT_ERROR;
  }

  const paymentType = ceramiqueCourseMirrorPaymentType(courseRegistrationId);

  for (const session of sessions) {
    const { reservedStart, reservedEnd } = reservedWindowForSession(
      session,
      window.start,
      window.end,
    );
    if (reservedEnd.getTime() <= reservedStart.getTime()) {
      continue;
    }

    const activeRegistrations = await loadActiveEncadreeRegistrations(
      supabase,
      session.id,
    );
    if (!activeRegistrations) {
      return MIRROR_FAILED_ERROR;
    }

    if (
      hasOverlappingOwnRegistration(
        activeRegistrations,
        userId,
        reservedStart,
        reservedEnd,
      )
    ) {
      continue;
    }

    if (
      !sessionHasCapacity(
        session,
        activeRegistrations,
        reservedStart,
        reservedEnd,
        participantCount,
        0,
      )
    ) {
      return ENCADREE_FULL_ERROR;
    }

    const { error: insertError } = await supabase.from("registration").insert({
      session_id: session.id,
      user_id: userId,
      payment_type: paymentType,
      participant_count: participantCount,
      companion_first_names: participantNames.slice(1),
      participant_names: participantNames,
      participant_emails: participantEmails,
      reserved_start_ts: reservedStart.toISOString(),
      reserved_end_ts: reservedEnd.toISOString(),
    });

    if (insertError) {
      console.error("ceramiqueCourseMirror: insert failed", {
        courseRegistrationId,
        encadreeSessionId: session.id,
        error: insertError,
      });
      return MIRROR_FAILED_ERROR;
    }
  }

  return null;
}

export async function mirrorCeramiqueCourseRegistrations(
  supabase: SupabaseClient,
  {
    userId,
    activity,
    registrations,
    participantCount,
    participantNames = [],
    participantEmails = [],
  }: {
    userId: string;
    activity: ActivityLike | null | undefined;
    registrations: CeramiqueCourseRegistrationRef[];
    participantCount: number;
    participantNames?: string[];
    participantEmails?: string[];
  },
): Promise<string | null> {
  if (!isCeramiqueCourseActivity(activity)) {
    return null;
  }

  for (const registration of registrations) {
    const error = await insertCeramiqueCourseMirrorsForWindow(supabase, {
      userId,
      courseRegistrationId: registration.id,
      window: { start: registration.start, end: registration.end },
      participantCount,
      participantNames,
      participantEmails,
    });
    if (error) {
      return error;
    }
  }

  return null;
}

export async function listActiveCeramiqueCourseMirrorIds(
  supabase: SupabaseClient,
  courseRegistrationIds: string[],
): Promise<string[]> {
  if (courseRegistrationIds.length === 0) {
    return [];
  }

  const paymentTypes = courseRegistrationIds.map(ceramiqueCourseMirrorPaymentType);
  const { data: mirrors, error } = await supabase
    .from("registration")
    .select("id")
    .in("payment_type", paymentTypes);

  if (error) {
    console.error("ceramiqueCourseMirror: failed to list mirrors", error);
    return [];
  }

  const mirrorIds = mirrors?.map((row) => row.id) ?? [];
  if (mirrorIds.length === 0) {
    return [];
  }

  const { data: statuses, error: statusesError } = await supabase
    .from("registration_status")
    .select("registration_id, status, created_at")
    .in("registration_id", mirrorIds)
    .order("created_at", { ascending: false });

  if (statusesError) {
    console.error("ceramiqueCourseMirror: failed to list mirror statuses", statusesError);
    return [];
  }

  return Array.from(getLatestActiveRegistrationIds(mirrorIds, statuses ?? []));
}

export async function cancelRegistrationsByIds(
  supabase: SupabaseClient,
  registrationIds: string[],
): Promise<string | null> {
  const uniqueIds = Array.from(new Set(registrationIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return null;
  }

  const { error } = await supabase.from("registration_status").insert(
    uniqueIds.map((registrationId) => ({
      registration_id: registrationId,
      status: "CANCELLED",
    })),
  );

  if (error) {
    console.error("ceramiqueCourseMirror: cancel failed", error);
    return error.message;
  }

  return null;
}

export async function rollbackCeramiqueCourseBooking(
  supabase: SupabaseClient,
  courseRegistrationIds: string[],
) {
  const mirrorIds = await listActiveCeramiqueCourseMirrorIds(
    supabase,
    courseRegistrationIds,
  );
  await cancelRegistrationsByIds(supabase, [
    ...courseRegistrationIds,
    ...mirrorIds,
  ]);
}

export async function loadCeramiqueCourseRegistrationsForUserSession(
  supabase: SupabaseClient,
  {
    userId,
    sessionId,
  }: {
    userId: string;
    sessionId: string;
  },
): Promise<CeramiqueCourseRegistrationRef[]> {
  const { data: session } = await supabase
    .from("session")
    .select("id, start_ts, end_ts, session_group_id")
    .eq("id", sessionId)
    .maybeSingle();

  if (!session) {
    return [];
  }

  let sessionIds = [session.id];
  const sessionsById = new Map<string, { start_ts: string; end_ts: string }>([
    [session.id, { start_ts: session.start_ts, end_ts: session.end_ts }],
  ]);

  if (session.session_group_id) {
    const grouped = await listSeriesSessions(supabase, session.session_group_id);
    if (!grouped.error && grouped.sessions.length > 0) {
      sessionIds = grouped.sessions.map((part) => part.id);
      for (const part of grouped.sessions) {
        sessionsById.set(part.id, {
          start_ts: part.start_ts,
          end_ts: part.end_ts,
        });
      }
    }
  }

  const { data: registrations } = await supabase
    .from("registration")
    .select("id, session_id")
    .eq("user_id", userId)
    .in("session_id", sessionIds);

  const registrationIds = registrations?.map((row) => row.id) ?? [];
  if (registrationIds.length === 0) {
    return [];
  }

  const { data: statuses } = await supabase
    .from("registration_status")
    .select("registration_id, status, created_at")
    .in("registration_id", registrationIds)
    .order("created_at", { ascending: false });

  const activeIds = getLatestActiveRegistrationIds(
    registrationIds,
    statuses ?? [],
  );

  return (registrations ?? [])
    .filter((row) => activeIds.has(row.id) && row.session_id)
    .map((row) => {
      const part = sessionsById.get(row.session_id as string);
      return {
        id: row.id,
        sessionId: row.session_id as string,
        start: new Date(part?.start_ts ?? session.start_ts),
        end: new Date(part?.end_ts ?? session.end_ts),
      };
    });
}

export async function expandAdminCeramiqueLinkedCancellation(
  supabase: SupabaseClient,
  registration: { id: string; payment_type: string | null },
): Promise<string[]> {
  const ids = new Set<string>([registration.id]);
  const linkedCourseId = courseRegistrationIdFromCeramiqueMirror(
    registration.payment_type,
  );
  const courseRegistrationId = linkedCourseId ?? registration.id;
  if (linkedCourseId) {
    ids.add(linkedCourseId);
  }

  const mirrorIds = await listActiveCeramiqueCourseMirrorIds(supabase, [
    courseRegistrationId,
  ]);
  for (const mirrorId of mirrorIds) {
    ids.add(mirrorId);
  }

  return Array.from(ids);
}
