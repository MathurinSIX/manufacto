import type { SupabaseClient } from "@supabase/supabase-js";

import { inferPracticeDiscipline } from "@/lib/course-disciplines";
const HOUR_MS = 60 * 60 * 1000;

export const DISCOVERY_PACK_MIRROR_PAYMENT = "discovery_pack_mirror";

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

async function findEncadreeActivityId(
  supabase: SupabaseClient,
  discipline: string,
): Promise<string | null> {
  const { data: activities, error } = await supabase
    .from("activity")
    .select("id, name, discipline")
    .eq("type", "autonomie_encadree")
    .is("deleted_at", null);

  if (error) {
    console.error("mirrorDiscoveryPack: failed to list encadree activities", error);
    return null;
  }

  for (const activity of activities ?? []) {
    const resolved = inferPracticeDiscipline(activity.name ?? "", activity.discipline);
    if (resolved === discipline) {
      return activity.id;
    }
  }

  return null;
}

async function findOverlappingEncadreeSession(
  supabase: SupabaseClient,
  activityId: string,
  windowStart: Date,
  windowEnd: Date,
) {
  const { data: sessions, error } = await supabase
    .from("session")
    .select("id, start_ts, end_ts")
    .eq("activity_id", activityId)
    .lt("start_ts", windowEnd.toISOString())
    .gt("end_ts", windowStart.toISOString())
    .order("start_ts", { ascending: true });

  if (error) {
    console.error("mirrorDiscoveryPack: session lookup failed", error);
    return null;
  }

  if (!sessions?.length) {
    return null;
  }

  const exact = sessions.find(
    (session) => new Date(session.start_ts).getTime() === windowStart.getTime(),
  );
  return exact ?? sessions[0];
}

function hasOverlappingOwnRegistration(
  activeRegistrations: {
    user_id: string;
    reserved_start_ts: string | null;
    reserved_end_ts: string | null;
  }[],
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
    return registrationStart < windowEnd.getTime() && registrationEnd > windowStart.getTime();
  });
}

export async function mirrorDiscoveryPackToEncadreeRegistration(
  supabase: SupabaseClient,
  {
    userId,
    packRegistrationId,
    packActivityId,
    reservationStart,
    reservationEnd,
    participantCount,
    participantNames = [],
    participantEmails = [],
    reservedMachines = [],
  }: {
    userId: string;
    packRegistrationId: string;
    packActivityId: string;
    reservationStart: Date;
    reservationEnd: Date;
    participantCount: number;
    participantNames?: string[];
    participantEmails?: string[];
    reservedMachines?: string[];
  },
) {
  const { data: packActivity, error: packActivityError } = await supabase
    .from("activity")
    .select("id, type, name, discipline")
    .eq("id", packActivityId)
    .maybeSingle();

  if (packActivityError || !packActivity) {
    console.error("mirrorDiscoveryPack: pack activity not found", packActivityError);
    return;
  }

  if (packActivity.type !== "pack_decouverte") {
    return;
  }

  if (
    Number.isNaN(reservationStart.getTime()) ||
    Number.isNaN(reservationEnd.getTime()) ||
    reservationEnd.getTime() <= reservationStart.getTime()
  ) {
    console.warn("mirrorDiscoveryPack: invalid reservation window", {
      packRegistrationId,
      reservationStart,
      reservationEnd,
    });
    return;
  }

  const discipline = inferPracticeDiscipline(packActivity.name ?? "", packActivity.discipline);
  if (!discipline) {
    console.warn("mirrorDiscoveryPack: could not infer discipline", {
      packRegistrationId,
      activityId: packActivityId,
    });
    return;
  }

  const encadreeActivityId = await findEncadreeActivityId(supabase, discipline);
  if (!encadreeActivityId) {
    console.warn("mirrorDiscoveryPack: no encadree activity for discipline", {
      packRegistrationId,
      discipline,
    });
    return;
  }

  const paymentType = `${DISCOVERY_PACK_MIRROR_PAYMENT}:${packRegistrationId}`;

  for (
    let hour = reservationStart.getTime();
    hour < reservationEnd.getTime();
    hour += HOUR_MS
  ) {
    const windowStart = new Date(hour);
    const windowEnd = new Date(Math.min(hour + HOUR_MS, reservationEnd.getTime()));

    const encadreeSession = await findOverlappingEncadreeSession(
      supabase,
      encadreeActivityId,
      windowStart,
      windowEnd,
    );

    if (!encadreeSession) {
      console.warn("mirrorDiscoveryPack: no encadree session for hour", {
        packRegistrationId,
        discipline,
        windowStart: windowStart.toISOString(),
        windowEnd: windowEnd.toISOString(),
      });
      continue;
    }

    const sessionStart = new Date(encadreeSession.start_ts);
    const sessionEnd = new Date(encadreeSession.end_ts);
    const reservedStart =
      windowStart.getTime() < sessionStart.getTime() ? sessionStart : windowStart;
    const reservedEnd =
      windowEnd.getTime() > sessionEnd.getTime() ? sessionEnd : windowEnd;

    const { data: registrations, error: registrationsError } = await supabase
      .from("registration")
      .select("id, user_id, reserved_start_ts, reserved_end_ts, participant_count")
      .eq("session_id", encadreeSession.id);

    if (registrationsError) {
      console.error("mirrorDiscoveryPack: registration load failed", registrationsError);
      continue;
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
      console.error("mirrorDiscoveryPack: status load failed", statusesError);
      continue;
    }

    const activeRegistrationIds = getLatestActiveRegistrationIds(
      registrationIds,
      statuses ?? [],
    );
    const activeRegistrations =
      registrations?.filter((row) => activeRegistrationIds.has(row.id)) ?? [];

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

    const { error: insertError } = await supabase.from("registration").insert({
      session_id: encadreeSession.id,
      user_id: userId,
      payment_type: paymentType,
      participant_count: participantCount,
      companion_first_names: participantNames.slice(1),
      participant_names: participantNames,
      participant_emails: participantEmails,
      reserved_start_ts: reservedStart.toISOString(),
      reserved_end_ts: reservedEnd.toISOString(),
      ...(reservedMachines.length ? { reserved_machines: reservedMachines } : {}),
    });

    if (insertError) {
      console.error("mirrorDiscoveryPack: insert failed", {
        packRegistrationId,
        encadreeSessionId: encadreeSession.id,
        error: insertError,
      });
    }
  }
}