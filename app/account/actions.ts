"use server";

import { createClient } from "@/lib/supabase/server";
import {
  cancelSquareSubscription,
  resolveSquareSubscriptionId,
} from "@/lib/square/subscriptions";
import { parseSquarePaymentId } from "@/lib/format-payment-type";
import { getAdminClient, refundSquarePayment, retrieveSquarePayment } from "@/lib/square/server";
import { getPracticeHourlyCounts } from "@/lib/practice-capacity";
import {
  bookingParticipantsAreValid,
  clampParticipantCount,
  isOptionalBookingEmail,
  normalizeBookingParticipants,
  sumParticipantCount,
  type BookingParticipant,
} from "@/lib/participant-count";
import { revalidatePath } from "next/cache";
import { notifyRegistrationConfirmed } from "@/lib/email/registration-emails";
import { isSameParisDay } from "@/lib/paris-time";
import { notifyAdminSameDayRegistration } from "@/lib/email/admin-same-day-notify";
import { getUserLegalCompliance,
  legalDocsRequiredError,
} from "@/lib/legal/status";
import { resolveAccountUserId } from "@/lib/account-share";
import { saveExpiredCreditsPotPreference as persistExpiredCreditsPotPreference } from "@/lib/credit-expiry";
import { syncUserSubscriptionCredits } from "@/lib/user-subscription";
import {
  INCLUDED_SERIES_PAYMENT,
  bookableSeriesParts,
  listSeriesSessions,
  type SeriesSession,
} from "@/lib/course-session-series";
import {
  assertCeramiqueCourseEncadreeAvailable,
  cancelRegistrationsByIds,
  courseRegistrationIdFromCeramiqueMirror,
  isCeramiqueCourseActivity,
  listActiveCeramiqueCourseMirrorIds,
  loadCeramiqueCourseRegistrationsForUserSession,
  mirrorCeramiqueCourseRegistrations,
  rollbackCeramiqueCourseBooking,
} from "@/lib/ceramique-course-mirror-encadree";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Allow booking up to 15 minutes after a session/hour has started. */
const BOOKING_GRACE_MS = 15 * 60 * 1000;

type PaymentType = "credits" | "stripe" | "gift_card";

type RegistrationStatusRow = {
  registration_id: string;
  status: string;
  created_at: string;
};

type ActivityRow = {
  id: string;
  name?: string | null;
  nb_credits: number | string | null;
  price?: number | string | null;
  type: string | null;
  discipline?: string | null;
};

type RegistrationRow = {
  id: string;
  user_id: string;
  reserved_start_ts: string | null;
  reserved_end_ts: string | null;
  participant_count?: number | null;
};

import {
  canUserCancelRegistration,
  getRegistrationStartTime,
  USER_CANCELLATION_DEADLINE_ERROR,
} from "@/lib/cancellation-policy";
import {
  ACCOMPAGNEMENT_ACTIVITY_TYPE,
  getMinPracticeReservationHours,
} from "@/lib/practice-reservation";
import { inferPracticeDiscipline } from "@/lib/course-disciplines";
import {
  isPotterWheelUnavailable,
  isWorkshopMachineId,
  machinesForDiscipline,
} from "@/lib/workshop-machines";

const PRACTICE_ACTIVITY_TYPES = new Set([
  "autonomie",
  "autonomie_encadree",
  "accompagnement",
  "cuisson",
]);

function bookingFromInputs(
  participantCountInput: number,
  companionFirstNamesInput: string[],
  participantEmailsInput: string[],
  participantNamesInput: string[],
): { error: string | null; participants: BookingParticipant[] } {
  const participantCount = clampParticipantCount(participantCountInput);
  const names =
    participantNamesInput.length > 0
      ? participantNamesInput
      : ["", ...companionFirstNamesInput];
  const participants = normalizeBookingParticipants(
    Array.from({ length: participantCount }, (_, index) => ({
      name: names[index] ?? "",
      email: participantEmailsInput[index] ?? "",
    })),
  );

  if (!bookingParticipantsAreValid(participants)) {
    const invalidEmail = participants.some(
      (participant) => !isOptionalBookingEmail(participant.email),
    );
    return {
      error: invalidEmail
        ? "Un e-mail de participant n'est pas valide."
        : "Indiquez le nom de chaque personne.",
      participants: [],
    };
  }

  return { error: null, participants };
}

function toNumber(value: number | string | null | undefined) {
  if (typeof value === "number") return value;
  if (typeof value === "string") return parseFloat(value) || 0;
  return 0;
}

function activityFromSession(
  activity: ActivityRow | ActivityRow[] | null | undefined,
) {
  if (Array.isArray(activity)) return activity[0] ?? null;
  return activity ?? null;
}

function isWholeHour(date: Date) {
  return (
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  );
}

function getLatestActiveRegistrationIds(
  registrationIds: string[],
  statuses?: RegistrationStatusRow[] | null,
) {
  if (!registrationIds.length) {
    return new Set<string>();
  }

  if (!statuses?.length) {
    return new Set(registrationIds);
  }

  const seen = new Set<string>();
  const active = new Set<string>();

  statuses.forEach((status) => {
    if (seen.has(status.registration_id)) return;
    seen.add(status.registration_id);
    if (status.status !== "CANCELLED") {
      active.add(status.registration_id);
    }
  });

  registrationIds.forEach((id) => {
    if (!seen.has(id)) {
      active.add(id);
    }
  });

  return active;
}

export async function registerForSession(
  sessionId: string,
  paymentType: PaymentType,
  reservation?: { start: string; end: string },
  participantCountInput = 1,
  companionFirstNamesInput: string[] = [],
  giftCardCode?: string,
  participantEmailsInput: string[] = [],
  participantNamesInput: string[] = [],
) {
  const parsedBooking = bookingFromInputs(
    participantCountInput,
    companionFirstNamesInput,
    participantEmailsInput,
    participantNamesInput,
  );
  if (parsedBooking.error) {
    return { error: parsedBooking.error, registrationId: null };
  }
  const participantCount = parsedBooking.participants.length;
  const companionFirstNames = parsedBooking.participants
    .slice(1)
    .map((participant) => participant.name);
  const participantNames = parsedBooking.participants.map((participant) => participant.name);
  const participantEmails = parsedBooking.participants.map((participant) => participant.email);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Non authentifié", registrationId: null };
  }

  const accountUserId = await resolveAccountUserId(supabase, user.id);

  const compliance = await getUserLegalCompliance(supabase, accountUserId);
  if (!compliance.complete) {
    const required = legalDocsRequiredError();
    return { error: required.error, registrationId: null };
  }

  if (!UUID_RE.test(sessionId)) {
    return { error: "Session invalide", registrationId: null };
  }

  const { data: session, error: sessionError } = await supabase
    .from("session")
    .select(
      "id, start_ts, end_ts, max_registrations, session_group_id, activity:activity_id(id, name, nb_credits, price, type, discipline)",
    )
    .eq("id", sessionId)
    .maybeSingle();

  if (sessionError || !session) {
    console.error("Error fetching session:", sessionError);
    return { error: "Session introuvable", registrationId: null };
  }

  const sessionStart = new Date(session.start_ts);
  const sessionEnd = new Date(session.end_ts);
  const activity = activityFromSession(session.activity as ActivityRow | ActivityRow[] | null);
  const isPracticeActivity = PRACTICE_ACTIVITY_TYPES.has(activity?.type ?? "");
  const reservationStart = reservation?.start
    ? new Date(reservation.start)
    : null;
  const reservationEnd = reservation?.end ? new Date(reservation.end) : null;

  if (isPracticeActivity) {
    if (
      !reservationStart ||
      !reservationEnd ||
      Number.isNaN(reservationStart.getTime()) ||
      Number.isNaN(reservationEnd.getTime())
    ) {
      return { error: "Créneau de pratique libre invalide", registrationId: null };
    }

    if (!isWholeHour(reservationStart) || !isWholeHour(reservationEnd)) {
      return { error: "La réservation doit être faite par heure entière.", registrationId: null };
    }

    if (
      reservationStart.getTime() < sessionStart.getTime() ||
      reservationEnd.getTime() > sessionEnd.getTime() ||
      reservationEnd.getTime() <= reservationStart.getTime()
    ) {
      return { error: "Le créneau choisi n'est pas disponible.", registrationId: null };
    }

    const durationHours =
      (reservationEnd.getTime() - reservationStart.getTime()) / (60 * 60 * 1000);
    const minHours = getMinPracticeReservationHours(activity?.type);
    if (!Number.isInteger(durationHours) || durationHours < minHours) {
      return {
        error:
          minHours === 1
            ? "Choisissez au moins une heure de réservation."
            : `La réservation minimale est de ${minHours} heures consécutives.`,
        registrationId: null,
      };
    }

    if (
      activity?.type === ACCOMPAGNEMENT_ACTIVITY_TYPE &&
      durationHours !== 1
    ) {
      return {
        error: "Les séances d'accompagnement se réservent heure par heure.",
        registrationId: null,
      };
    }

    if (reservationStart.getTime() <= Date.now() - BOOKING_GRACE_MS) {
      return { error: "Ce créneau n'est plus réservable", registrationId: null };
    }
  } else if (sessionStart.getTime() <= Date.now() - BOOKING_GRACE_MS) {
    return { error: "Cette session n'est plus réservable", registrationId: null };
  } else if (reservationStart || reservationEnd) {
    return { error: "Cette activité se réserve sur une session fixe.", registrationId: null };
  }

  let seriesSessions: SeriesSession[] = [
    {
      id: session.id,
      start_ts: session.start_ts,
      end_ts: session.end_ts,
      max_registrations: session.max_registrations,
      session_group_id: session.session_group_id ?? null,
    },
  ];

  if (
    !isPracticeActivity &&
    activity?.type === "cours" &&
    session.session_group_id
  ) {
    const grouped = await listSeriesSessions(supabase, session.session_group_id);
    if (grouped.error || grouped.sessions.length === 0) {
      return {
        error: "Impossible de charger les dates de cette session",
        registrationId: null,
      };
    }
    const bookable = bookableSeriesParts(grouped.sessions, session.id);
    if (bookable.error) {
      return { error: bookable.error, registrationId: null };
    }
    seriesSessions = bookable.parts;
  }

  const seriesIds = seriesSessions.map((part) => part.id);

  const { data: registrations, error: registrationsError } = await supabase
    .from("registration")
    .select("id, user_id, session_id, reserved_start_ts, reserved_end_ts, participant_count")
    .in("session_id", seriesIds);

  if (registrationsError) {
    console.error("Error fetching registrations:", registrationsError);
    return { error: "Impossible de vérifier les inscriptions", registrationId: null };
  }

  const registrationIds = registrations?.map((registration) => registration.id) ?? [];
  const { data: statuses, error: statusesError } = registrationIds.length
    ? await supabase
        .from("registration_status")
        .select("registration_id, status, created_at")
        .in("registration_id", registrationIds)
        .order("created_at", { ascending: false })
    : { data: [], error: null };

  if (statusesError) {
    console.error("Error fetching registration statuses:", statusesError);
    return { error: "Impossible de vérifier les inscriptions", registrationId: null };
  }

  const activeRegistrationIds = getLatestActiveRegistrationIds(
    registrationIds,
    statuses,
  );
  const activeRegistrations =
    registrations?.filter((registration) => activeRegistrationIds.has(registration.id)) ?? [];

  if (
    !isPracticeActivity &&
    activeRegistrations.some((registration) => registration.user_id === accountUserId)
  ) {
    return { error: "Vous êtes déjà inscrit à cette session.", registrationId: null };
  }

  if (isPracticeActivity) {
    const overlappingOwnRegistration = activeRegistrations.some((registration) => {
      if (registration.user_id !== accountUserId) return false;
      if (!registration.reserved_start_ts || !registration.reserved_end_ts) {
        return false;
      }
      return (
        new Date(registration.reserved_start_ts).getTime() < reservationEnd!.getTime() &&
        new Date(registration.reserved_end_ts).getTime() > reservationStart!.getTime()
      );
    });

    if (overlappingOwnRegistration) {
      return { error: "Vous avez déjà une réservation sur ce créneau.", registrationId: null };
    }

    if (session.max_registrations !== null) {
      const counts = getPracticeHourlyCounts(
        reservationStart!,
        reservationEnd!,
        activeRegistrations.map((registration) => ({
          reservedStartTs: registration.reserved_start_ts,
          reservedEndTs: registration.reserved_end_ts,
          participantCount: registration.participant_count,
        })),
      );
      const isAnyHourFull = Array.from(counts.values()).some(
        (count) => count + participantCount > session.max_registrations!,
      );

      if (isAnyHourFull) {
        return { error: "Ce créneau est complet sur au moins une heure.", registrationId: null };
      }
    }
  } else {
    for (const part of seriesSessions) {
      const partRegistrations = activeRegistrations.filter(
        (registration) => registration.session_id === part.id,
      );
      if (
        part.max_registrations !== null &&
        sumParticipantCount(partRegistrations) + participantCount >
          part.max_registrations
      ) {
        return { error: "Cette session est complète.", registrationId: null };
      }
    }
  }

  if (!isPracticeActivity && isCeramiqueCourseActivity(activity)) {
    const encadreeError = await assertCeramiqueCourseEncadreeAvailable(
      getAdminClient(),
      {
        userId: accountUserId,
        activity,
        windows: seriesSessions.map((part) => ({
          start: new Date(part.start_ts),
          end: new Date(part.end_ts),
        })),
        participantCount,
      },
    );
    if (encadreeError) {
      return { error: encadreeError, registrationId: null };
    }
  }

  const durationHours =
    isPracticeActivity && reservationStart && reservationEnd
      ? (reservationEnd.getTime() - reservationStart.getTime()) / (60 * 60 * 1000)
      : 1;
  const requiredCredits =
    toNumber(activity?.nb_credits) * durationHours * participantCount;

  let validatedGiftCard: Awaited<
    ReturnType<
      typeof import("@/lib/gift-cards/redeem").validateGiftCardForBooking
    >
  > | null = null;

  if (paymentType === "gift_card") {
    if (!giftCardCode?.trim()) {
      return { error: "Code carte cadeau requis.", registrationId: null };
    }

    const { validateGiftCardForBooking } = await import("@/lib/gift-cards/redeem");
    const validation = await validateGiftCardForBooking(giftCardCode, {
      activityId: activity?.id,
      sessionId,
      requiredCredits,
      requiredAmountCents:
        activity?.price !== null && activity?.price !== undefined
          ? Math.round(toNumber(activity.price) * 100)
          : undefined,
      participantCount,
    });

    if (validation.ok === false) {
      return { error: validation.error, registrationId: null };
    }

    validatedGiftCard = validation;
  }

  if (paymentType === "credits") {
    if (requiredCredits > 0) {
      await syncUserSubscriptionCredits(getAdminClient(), accountUserId);
      const { data: credits, error: creditsError } = await supabase
        .from("credit")
        .select("amount")
        .eq("user_id", accountUserId);

      if (creditsError) {
        console.error("Error fetching credits:", creditsError);
        return { error: "Impossible de vérifier vos crédits", registrationId: null };
      }

      const availableCredits =
        credits?.reduce((total, credit) => total + toNumber(credit.amount), 0) ?? 0;

      if (availableCredits < requiredCredits) {
        return {
          error: `Vous n'avez pas assez de crédits. Vous avez ${availableCredits} crédit${availableCredits !== 1 ? "s" : ""} et il en faut ${requiredCredits}.`,
          registrationId: null,
        };
      }
    }
  }

  const resolvedPaymentType =
    paymentType === "gift_card" && validatedGiftCard?.ok
      ? (await import("@/lib/gift-cards/redeem")).giftCardPaymentType(
          validatedGiftCard.giftCard.id,
        )
      : paymentType;

  const { data, error } = await supabase
    .from("registration")
    .insert({
      session_id: sessionId,
      user_id: accountUserId,
      payment_type: resolvedPaymentType,
      participant_count: participantCount,
      companion_first_names: companionFirstNames,
      participant_names: participantNames,
      participant_emails: participantEmails,
      reserved_start_ts: isPracticeActivity ? reservationStart!.toISOString() : null,
      reserved_end_ts: isPracticeActivity ? reservationEnd!.toISOString() : null,
    })
    .select("id")
    .single();

  if (error) {
    console.error("Error creating registration:", error);
    return { error: "Votre inscription n'a pas pu être enregistrée.", registrationId: null };
  }

  if (paymentType === "gift_card" && validatedGiftCard?.ok) {
    const { redeemGiftCardForRegistration } = await import("@/lib/gift-cards/redeem");
    const redeemResult = await redeemGiftCardForRegistration({
      giftCard: validatedGiftCard.giftCard,
      userId: accountUserId,
      registrationId: data.id,
      creditsUsed:
        validatedGiftCard.giftCard.kind === "credits" ? requiredCredits : 0,
      amountCentsUsed:
        validatedGiftCard.giftCard.kind === "course"
          ? Math.round(toNumber(activity?.price) * 100) * participantCount
          : 0,
    });

    if (redeemResult.ok === false) {
      await getAdminClient().from("registration").delete().eq("id", data.id);
      return { error: redeemResult.error, registrationId: null };
    }
  }

  const includedSessions = seriesSessions.filter((part) => part.id !== session.id);
  if (includedSessions.length > 0) {
    const { error: includedError } = await supabase.from("registration").insert(
      includedSessions.map((part) => ({
        session_id: part.id,
        user_id: accountUserId,
        payment_type: INCLUDED_SERIES_PAYMENT,
        participant_count: participantCount,
        companion_first_names: companionFirstNames,
        participant_names: participantNames,
        participant_emails: participantEmails,
        reserved_start_ts: null,
        reserved_end_ts: null,
      })),
    );

    if (includedError) {
      console.error("Error creating series registrations:", includedError);
      await supabase.from("registration_status").insert({
        registration_id: data.id,
        status: "CANCELLED",
      });
      return {
        error: "Votre inscription n'a pas pu être enregistrée.",
        registrationId: null,
      };
    }
  }

  if (!isPracticeActivity && isCeramiqueCourseActivity(activity)) {
    const adminClient = getAdminClient();
    const courseRegistrations = await loadCeramiqueCourseRegistrationsForUserSession(
      adminClient,
      { userId: accountUserId, sessionId },
    );
    const mirrorError = await mirrorCeramiqueCourseRegistrations(adminClient, {
      userId: accountUserId,
      activity,
      registrations: courseRegistrations,
      participantCount,
      participantNames,
      participantEmails,
    });
    if (mirrorError) {
      await rollbackCeramiqueCourseBooking(
        adminClient,
        courseRegistrations.map((registration) => registration.id),
      );
      return { error: mirrorError, registrationId: null };
    }
  }

  revalidatePath("/account");
  revalidatePath("/cours");
  revalidatePath("/reserver");
  revalidatePath("/admin");
  revalidatePath(`/admin/users/${accountUserId}`);

  void notifyRegistrationConfirmed(data.id).catch((err) => {
    console.error("Failed to send registration confirmation email:", err);
  });

  const bookingStart = isPracticeActivity
    ? reservationStart!
    : sessionStart;
  if (isSameParisDay(bookingStart)) {
    void notifyAdminSameDayRegistration({
      registrationId: data.id,
      userEmail: user.email ?? undefined,
      userName:
        [user.user_metadata?.first_name, user.user_metadata?.last_name]
          .filter(Boolean)
          .join(" ") || user.email || "Participant",
      activityName: activity?.name ?? "Activité",
      startTs: bookingStart.toISOString(),
      endTs: (isPracticeActivity ? reservationEnd! : sessionEnd).toISOString(),
    }).catch((err) => {
      console.error("Failed to send same-day admin notification:", err);
    });
  }

  return { error: null, registrationId: data.id };
}

const HOUR_MS = 60 * 60 * 1000;

type PracticeReservationBlock = { sessionId: string; start: string; end: string };

type SessionWithActivity = {
  id: string;
  start_ts: string;
  end_ts: string;
  max_registrations: number | null;
  activity_id: string;
  activity: ActivityRow | ActivityRow[] | null;
};

/**
 * Atomically register a practice reservation that may span multiple contiguous
 * sessions. The minimum-duration rule is enforced on the *total* contiguous
 * span, not per-block, so a user booking 2h that crosses a session boundary
 * (e.g. 18-19 in session A and 19-20 in session B) is accepted as a single
 * 2-hour reservation rather than rejected as two separate 1-hour ones.
 */
export async function registerForPracticeReservation(
  blocks: PracticeReservationBlock[],
  paymentType: PaymentType,
  participantCountInput = 1,
  companionFirstNamesInput: string[] = [],
  giftCardCode?: string,
  participantEmailsInput: string[] = [],
  participantNamesInput: string[] = [],
  machinesInput: string[] = [],
) {
  const parsedBooking = bookingFromInputs(
    participantCountInput,
    companionFirstNamesInput,
    participantEmailsInput,
    participantNamesInput,
  );
  if (parsedBooking.error) {
    return { error: parsedBooking.error, registrationIds: [] as string[] };
  }
  const participantCount = parsedBooking.participants.length;
  const companionFirstNames = parsedBooking.participants
    .slice(1)
    .map((participant) => participant.name);
  const participantNames = parsedBooking.participants.map((participant) => participant.name);
  const participantEmails = parsedBooking.participants.map((participant) => participant.email);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Non authentifié", registrationIds: [] as string[] };
  }

  const accountUserId = await resolveAccountUserId(supabase, user.id);

  const compliance = await getUserLegalCompliance(supabase, accountUserId);
  if (!compliance.complete) {
    const required = legalDocsRequiredError();
    return { error: required.error, registrationIds: [] as string[] };
  }

  if (!blocks.length) {
    return { error: "Aucun créneau sélectionné.", registrationIds: [] };
  }

  for (const block of blocks) {
    if (!UUID_RE.test(block.sessionId)) {
      return { error: "Session invalide", registrationIds: [] };
    }
  }

  const sortedBlocks = [...blocks]
    .map((block) => ({
      sessionId: block.sessionId,
      start: new Date(block.start),
      end: new Date(block.end),
    }))
    .sort((a, b) => a.start.getTime() - b.start.getTime());

  for (const block of sortedBlocks) {
    if (
      Number.isNaN(block.start.getTime()) ||
      Number.isNaN(block.end.getTime()) ||
      block.end.getTime() <= block.start.getTime() ||
      !isWholeHour(block.start) ||
      !isWholeHour(block.end)
    ) {
      return {
        error: "La réservation doit être faite par heure entière.",
        registrationIds: [],
      };
    }
  }

  for (let index = 1; index < sortedBlocks.length; index += 1) {
    const previous = sortedBlocks[index - 1];
    const current = sortedBlocks[index];
    if (current.start.getTime() !== previous.end.getTime()) {
      return {
        error: "Les créneaux sélectionnés doivent être consécutifs.",
        registrationIds: [],
      };
    }
  }

  const sessionIds = Array.from(new Set(sortedBlocks.map((block) => block.sessionId)));
  const { data: sessionRows, error: sessionsError } = await supabase
    .from("session")
    .select(
      "id, start_ts, end_ts, max_registrations, activity_id, activity:activity_id(id, name, nb_credits, type, discipline)",
    )
    .in("id", sessionIds);

  if (sessionsError) {
    console.error("Error fetching sessions for practice reservation:", sessionsError);
    return { error: "Session introuvable", registrationIds: [] };
  }

  const sessions = (sessionRows ?? []) as SessionWithActivity[];
  if (sessions.length !== sessionIds.length) {
    return { error: "Session introuvable", registrationIds: [] };
  }

  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  const firstActivity = activityFromSession(sessions[0].activity);
  if (!firstActivity) {
    return { error: "Activité introuvable", registrationIds: [] };
  }

  for (const session of sessions) {
    const activity = activityFromSession(session.activity);
    if (!activity || activity.id !== firstActivity.id) {
      return {
        error: "Les créneaux doivent appartenir à la même activité.",
        registrationIds: [],
      };
    }
  }

  if (!PRACTICE_ACTIVITY_TYPES.has(firstActivity.type ?? "")) {
    return {
      error: "Cette activité ne se réserve pas en pratique libre.",
      registrationIds: [],
    };
  }

  for (const block of sortedBlocks) {
    const session = sessionsById.get(block.sessionId)!;
    const sessionStart = new Date(session.start_ts);
    const sessionEnd = new Date(session.end_ts);
    if (
      block.start.getTime() < sessionStart.getTime() ||
      block.end.getTime() > sessionEnd.getTime()
    ) {
      return { error: "Le créneau choisi n'est pas disponible.", registrationIds: [] };
    }
    if (block.start.getTime() <= Date.now() - BOOKING_GRACE_MS) {
      return { error: "Ce créneau n'est plus réservable", registrationIds: [] };
    }
  }

  const totalStart = sortedBlocks[0].start;
  const totalEnd = sortedBlocks[sortedBlocks.length - 1].end;
  const totalDurationHours =
    (totalEnd.getTime() - totalStart.getTime()) / HOUR_MS;
  const minHours = getMinPracticeReservationHours(firstActivity.type);

  if (
    firstActivity.type === ACCOMPAGNEMENT_ACTIVITY_TYPE &&
    !sortedBlocks.every(
      (block) => block.end.getTime() - block.start.getTime() === HOUR_MS,
    )
  ) {
    return {
      error: "Les séances d'accompagnement se réservent heure par heure.",
      registrationIds: [],
    };
  }

  if (!Number.isInteger(totalDurationHours) || totalDurationHours < minHours) {
    return {
      error:
        minHours === 1
          ? "Choisissez au moins une heure de réservation."
          : `La réservation minimale est de ${minHours} heures consécutives.`,
      registrationIds: [],
    };
  }

  const { data: existingRegistrations, error: registrationsError } = await supabase
    .from("registration")
    .select("id, user_id, session_id, reserved_start_ts, reserved_end_ts, participant_count")
    .in("session_id", sessionIds);

  if (registrationsError) {
    console.error("Error fetching registrations:", registrationsError);
    return { error: "Impossible de vérifier les inscriptions", registrationIds: [] };
  }

  const existingIds = existingRegistrations?.map((row) => row.id) ?? [];
  const { data: statuses, error: statusesError } = existingIds.length
    ? await supabase
        .from("registration_status")
        .select("registration_id, status, created_at")
        .in("registration_id", existingIds)
        .order("created_at", { ascending: false })
    : { data: [], error: null };

  if (statusesError) {
    console.error("Error fetching registration statuses:", statusesError);
    return { error: "Impossible de vérifier les inscriptions", registrationIds: [] };
  }

  const activeRegistrationIds = getLatestActiveRegistrationIds(existingIds, statuses);
  const activeRegistrations =
    (existingRegistrations ?? []).filter((registration) =>
      activeRegistrationIds.has(registration.id),
    );

  const ownOverlaps = activeRegistrations.some((registration) => {
    if (registration.user_id !== accountUserId) return false;
    if (!registration.reserved_start_ts || !registration.reserved_end_ts) {
      return false;
    }
    const existingStart = new Date(registration.reserved_start_ts).getTime();
    const existingEnd = new Date(registration.reserved_end_ts).getTime();
    return sortedBlocks.some(
      (block) =>
        existingStart < block.end.getTime() &&
        existingEnd > block.start.getTime(),
    );
  });

  if (ownOverlaps) {
    return {
      error: "Vous avez déjà une réservation sur ce créneau.",
      registrationIds: [],
    };
  }

  for (const block of sortedBlocks) {
    const session = sessionsById.get(block.sessionId)!;
    if (session.max_registrations === null) continue;
    const sessionRegistrations = activeRegistrations.filter(
      (registration) => registration.session_id === block.sessionId,
    );
    const counts = getPracticeHourlyCounts(
      block.start,
      block.end,
      sessionRegistrations.map((registration) => ({
        reservedStartTs: registration.reserved_start_ts,
        reservedEndTs: registration.reserved_end_ts,
        participantCount: registration.participant_count,
      })),
    );
    const isAnyHourFull = Array.from(counts.values()).some(
      (count) => count + participantCount > session.max_registrations!,
    );
    if (isAnyHourFull) {
      return {
        error: "Ce créneau est complet sur au moins une heure.",
        registrationIds: [],
      };
    }
  }

  const requiredCredits =
    toNumber(firstActivity.nb_credits) * totalDurationHours * participantCount;

  const requestedMachines = Array.from(
    new Set(machinesInput.map((machine) => machine.trim()).filter(Boolean)),
  );
  if (requestedMachines.length > 1) {
    return {
      error: "Vous ne pouvez réserver qu'une seule machine sur un même créneau.",
      registrationIds: [],
    };
  }
  const practiceDiscipline = inferPracticeDiscipline(
    firstActivity.name ?? "",
    firstActivity.discipline,
  );
  const allowedMachines = new Set(
    machinesForDiscipline(practiceDiscipline).map((machine) => machine.id),
  );
  if (
    requestedMachines.length > 0 &&
    firstActivity.type !== "autonomie" &&
    firstActivity.type !== "autonomie_encadree"
  ) {
    return {
      error: "Les machines se réservent en autonomie ou en autonomie encadrée.",
      registrationIds: [],
    };
  }
  if (
    requestedMachines.some(
      (machine) => !isWorkshopMachineId(machine) || !allowedMachines.has(machine),
    )
  ) {
    return {
      error: "Une des machines choisies n'est pas disponible pour cet atelier.",
      registrationIds: [],
    };
  }
  if (
    requestedMachines.some((machine) =>
      sortedBlocks.some((block) =>
        isPotterWheelUnavailable({
          activityType: firstActivity.type,
          machineId: machine,
          rangeStart: block.start,
          rangeEnd: block.end,
        }),
      ),
    )
  ) {
    return {
      error:
        "Le tour de potier n'est pas réservable le jeudi et le vendredi en autonomie encadrée.",
      registrationIds: [],
    };
  }

  let validatedGiftCard: Awaited<
    ReturnType<
      typeof import("@/lib/gift-cards/redeem").validateGiftCardForBooking
    >
  > | null = null;

  if (paymentType === "gift_card") {
    if (!giftCardCode?.trim()) {
      return { error: "Code carte cadeau requis.", registrationIds: [] };
    }

    const { validateGiftCardForBooking } = await import("@/lib/gift-cards/redeem");
    const validation = await validateGiftCardForBooking(giftCardCode, {
      activityId: firstActivity.id,
      sessionId: sortedBlocks[0]?.sessionId,
      requiredCredits,
      participantCount,
    });

    if (validation.ok === false) {
      return { error: validation.error, registrationIds: [] };
    }

    validatedGiftCard = validation;
  }

  if (paymentType === "credits") {
    if (requiredCredits > 0) {
      await syncUserSubscriptionCredits(getAdminClient(), accountUserId);
      const { data: credits, error: creditsError } = await supabase
        .from("credit")
        .select("amount")
        .eq("user_id", accountUserId);

      if (creditsError) {
        console.error("Error fetching credits:", creditsError);
        return {
          error: "Impossible de vérifier vos crédits",
          registrationIds: [],
        };
      }

      const availableCredits =
        credits?.reduce((total, credit) => total + toNumber(credit.amount), 0) ?? 0;

      if (availableCredits < requiredCredits) {
        return {
          error: `Vous n'avez pas assez de crédits. Vous avez ${availableCredits} crédit${availableCredits !== 1 ? "s" : ""} et il en faut ${requiredCredits}.`,
          registrationIds: [],
        };
      }
    }
  }

  const resolvedPaymentType =
    paymentType === "gift_card" && validatedGiftCard?.ok
      ? (await import("@/lib/gift-cards/redeem")).giftCardPaymentType(
          validatedGiftCard.giftCard.id,
        )
      : paymentType;

  const { data: inserted, error: insertError } = await supabase
    .from("registration")
    .insert(
      sortedBlocks.map((block) => ({
        session_id: block.sessionId,
        user_id: accountUserId,
        payment_type: resolvedPaymentType,
        participant_count: participantCount,
        companion_first_names: companionFirstNames,
        participant_names: participantNames,
        participant_emails: participantEmails,
        reserved_start_ts: block.start.toISOString(),
        reserved_end_ts: block.end.toISOString(),
        ...(requestedMachines.length
          ? { reserved_machines: requestedMachines }
          : {}),
      })),
    )
    .select("id");

  if (insertError || !inserted) {
    console.error("Error creating practice reservation:", insertError);
    const message = insertError?.message ?? "";
    return {
      error: message.includes("déjà réservée")
        ? "Cette machine est déjà réservée sur ce créneau."
        : message.includes("tour à bois")
          ? "Le tour à bois n'a plus assez de places sur ce créneau."
          : "Votre inscription n'a pas pu être enregistrée.",
      registrationIds: [],
    };
  }

  if (paymentType === "gift_card" && validatedGiftCard?.ok && inserted[0]) {
    const { redeemGiftCardForRegistration } = await import("@/lib/gift-cards/redeem");
    const redeemResult = await redeemGiftCardForRegistration({
      giftCard: validatedGiftCard.giftCard,
      userId: accountUserId,
      registrationId: inserted[0].id,
      creditsUsed: requiredCredits,
      amountCentsUsed: 0,
    });

    if (redeemResult.ok === false) {
      await getAdminClient()
        .from("registration")
        .delete()
        .in(
          "id",
          inserted.map((row) => row.id),
        );
      return { error: redeemResult.error, registrationIds: [] };
    }
  }

  revalidatePath("/account");
  revalidatePath("/cours");
  revalidatePath("/reserver");
  revalidatePath("/admin");
  revalidatePath(`/admin/users/${accountUserId}`);

  if (inserted[0]) {
    void notifyRegistrationConfirmed(inserted[0].id).catch((err) => {
      console.error("Failed to send registration confirmation email:", err);
    });
  }

  if (isSameParisDay(totalStart) && inserted[0]) {
    void notifyAdminSameDayRegistration({
      registrationId: inserted[0].id,
      userEmail: user.email ?? undefined,
      userName:
        [user.user_metadata?.first_name, user.user_metadata?.last_name]
          .filter(Boolean)
          .join(" ") || user.email || "Participant",
      activityName: firstActivity.name ?? "Pratique libre",
      startTs: totalStart.toISOString(),
      endTs: totalEnd.toISOString(),
    }).catch((err) => {
      console.error("Failed to send same-day admin notification:", err);
    });
  }

  return {
    error: null as string | null,
    registrationIds: inserted.map((row) => row.id),
  };
}

export async function cancelRegistration(registrationId: string) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Non authentifié" };
  }

  const accountUserId = await resolveAccountUserId(supabase, user.id);

  const { data: requestedRegistration, error: regError } = await supabase
    .from("registration")
    .select(
      "id, user_id, payment_type, reserved_start_ts, session:session_id(id, start_ts, session_group_id)",
    )
    .eq("id", registrationId)
    .eq("user_id", accountUserId)
    .single();

  if (regError) {
    console.error("Error fetching registration:", regError);
    const { data: existingReg } = await supabase
      .from("registration")
      .select("id")
      .eq("id", registrationId)
      .single();

    if (existingReg) {
      return { error: "Réservation introuvable" };
    }
    return { error: "Réservation introuvable" };
  }

  if (!requestedRegistration) {
    return { error: "Réservation introuvable" };
  }

  const linkedCourseRegistrationId = courseRegistrationIdFromCeramiqueMirror(
    requestedRegistration.payment_type,
  );
  let registration = requestedRegistration;

  if (linkedCourseRegistrationId) {
    const { data: courseRegistration, error: courseError } = await supabase
      .from("registration")
      .select(
        "id, user_id, payment_type, reserved_start_ts, session:session_id(id, start_ts, session_group_id)",
      )
      .eq("id", linkedCourseRegistrationId)
      .eq("user_id", accountUserId)
      .maybeSingle();

    if (courseError || !courseRegistration) {
      return { error: "Réservation introuvable" };
    }
    registration = courseRegistration;
  }

  const session = Array.isArray(registration.session)
    ? registration.session[0]
    : registration.session;

  let seriesStart = session?.start_ts ?? null;
  let registrationsToCancel: Array<{ id: string; payment_type: string | null }> = [
    { id: registration.id, payment_type: registration.payment_type },
  ];

  if (session?.session_group_id) {
    const grouped = await listSeriesSessions(supabase, session.session_group_id);
    if (!grouped.error && grouped.sessions.length > 0) {
      seriesStart = grouped.sessions.reduce<string | null>(
        (earliest, part) =>
          !earliest ||
          new Date(part.start_ts).getTime() < new Date(earliest).getTime()
            ? part.start_ts
            : earliest,
        seriesStart,
      );

      const { data: seriesRegistrations } = await supabase
        .from("registration")
        .select("id, payment_type")
        .eq("user_id", accountUserId)
        .in(
          "session_id",
          grouped.sessions.map((part) => part.id),
        );

      const seriesIds = seriesRegistrations?.map((row) => row.id) ?? [];
      const { data: seriesStatuses } = seriesIds.length
        ? await supabase
            .from("registration_status")
            .select("registration_id, status, created_at")
            .in("registration_id", seriesIds)
            .order("created_at", { ascending: false })
        : { data: [] };

      const activeIds = getLatestActiveRegistrationIds(
        seriesIds,
        seriesStatuses ?? [],
      );
      const activeSeries =
        seriesRegistrations?.filter((row) => activeIds.has(row.id)) ?? [];
      if (activeSeries.length > 0) {
        registrationsToCancel = activeSeries;
      }
    }
  }

  const registrationStart = getRegistrationStartTime(
    registration.reserved_start_ts,
    seriesStart,
  );

  if (
    registrationStart &&
    !canUserCancelRegistration(registrationStart)
  ) {
    return { error: USER_CANCELLATION_DEADLINE_ERROR };
  }

  const refundableStart = registration.reserved_start_ts ?? session?.start_ts ?? null;
  const refundableStartTs = refundableStart
    ? new Date(refundableStart).getTime()
    : null;
  const isFutureSession =
    refundableStartTs !== null &&
    !Number.isNaN(refundableStartTs) &&
    refundableStartTs > Date.now();

  const squarePaymentId = registrationsToCancel
    .map((row) => parseSquarePaymentId(row.payment_type))
    .find((paymentId): paymentId is string => Boolean(paymentId));

  if (squarePaymentId && isFutureSession) {
    try {
      await refundSquarePayment({
        paymentId: squarePaymentId,
        idempotencyKey: `rf-${registrationId}`,
        reason: "Annulation de réservation Manufacto",
      });
    } catch (refundError) {
      console.error("Square refund on cancellation failed:", refundError);
      return {
        error:
          "Le remboursement Square n'a pas pu être effectué. Réessayez ou contactez l'atelier.",
      };
    }
  }

  const mirrorIds = await listActiveCeramiqueCourseMirrorIds(
    getAdminClient(),
    registrationsToCancel.map((row) => row.id),
  );
  const registrationIdsToCancel = [
    ...registrationsToCancel.map((row) => row.id),
    ...mirrorIds,
  ];

  const statusError = await cancelRegistrationsByIds(
    getAdminClient(),
    registrationIdsToCancel,
  );

  if (statusError) {
    console.error("Error cancelling registration:", statusError);
    return { error: "Erreur lors de l'annulation" };
  }

  revalidatePath("/account");
  return { success: true };
}

export async function cancelSubscriptionPurchase(purchaseId: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Non authentifié" };
  }

  const accountUserId = await resolveAccountUserId(supabase, user.id);

  if (!UUID_RE.test(purchaseId)) {
    return { error: "Formule invalide" };
  }

  const { data: purchase, error: purchaseError } = await supabase
    .from("square_purchase")
    .select(
      "id, status, product_kind, square_subscription_id, square_customer_id, square_payment_id, fulfilled_at",
    )
    .eq("id", purchaseId)
    .eq("user_id", accountUserId)
    .eq("product_kind", "subscription")
    .maybeSingle();

  if (purchaseError) {
    console.error("Error fetching subscription purchase:", purchaseError);
    return { error: "Formule introuvable" };
  }

  if (!purchase) {
    return { error: "Formule introuvable" };
  }

  if (purchase.status === "cancelled") {
    revalidatePath("/account");
    return { success: true };
  }

  if (purchase.status !== "completed") {
    return { error: "Seule une formule confirmée peut être résiliée" };
  }

  let squareSubscriptionId: string | null = null;

  try {
    squareSubscriptionId = await resolveSquareSubscriptionId({
      squareSubscriptionId: purchase.square_subscription_id,
      squareCustomerId: purchase.square_customer_id,
      squarePaymentId: purchase.square_payment_id,
      fulfilledAt: purchase.fulfilled_at,
      retrievePayment: retrieveSquarePayment,
    });
  } catch (error) {
    console.error("Error resolving Square subscription:", error);
    return {
      error:
        "Impossible de retrouver l'abonnement Square. Réessayez ou contactez l'atelier.",
    };
  }

  if (!squareSubscriptionId) {
    const admin = getAdminClient();
    const { error: updateError } = await admin
      .from("square_purchase")
      .update({ status: "cancelled" })
      .eq("id", purchaseId)
      .eq("user_id", accountUserId)
      .eq("product_kind", "subscription")
      .eq("status", "completed");

    if (updateError) {
      console.error("Error marking subscription purchase cancelled:", updateError);
      return { error: "Erreur lors de la résiliation" };
    }

    revalidatePath("/account");
    return { success: true };
  }

  try {
    await cancelSquareSubscription(squareSubscriptionId);
  } catch (error) {
    console.error("Error cancelling Square subscription:", error);
    return {
      error:
        error instanceof Error
          ? error.message
          : "Square n'a pas pu annuler le prélèvement récurrent",
    };
  }

  const admin = getAdminClient();
  const { error: updateError } = await admin
    .from("square_purchase")
    .update({
      status: "cancelled",
      square_subscription_id: squareSubscriptionId ?? purchase.square_subscription_id,
      square_customer_id: purchase.square_customer_id,
    })
    .eq("id", purchaseId)
    .eq("user_id", accountUserId)
    .eq("product_kind", "subscription")
    .eq("status", "completed");

  if (updateError) {
    console.error("Error cancelling subscription purchase:", updateError);
    return {
      error:
        squareSubscriptionId
          ? "Le prélèvement Square est annulé, mais la mise à jour du compte a échoué. Contactez l'atelier."
          : "Erreur lors de la résiliation",
    };
  }

  revalidatePath("/account");
  return { success: true };
}

export async function getAccountCreditBalance() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { credits: 0, error: "Non authentifié" };
  }

  const accountUserId = await resolveAccountUserId(supabase, user.id);
  await syncUserSubscriptionCredits(getAdminClient(), accountUserId);

  const { data: credits, error } = await supabase
    .from("credit")
    .select("amount")
    .eq("user_id", accountUserId);

  if (error) {
    return { credits: 0, error: error.message };
  }

  const total =
    credits?.reduce((sum, credit) => {
      const amount =
        typeof credit.amount === "number"
          ? credit.amount
          : parseFloat(String(credit.amount)) || 0;
      return sum + amount;
    }, 0) ?? 0;

  return { credits: total, error: null };
}

export async function saveExpiredCreditsPotPreference({
  userId,
  refuse,
}: {
  userId: string;
  refuse: boolean;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Non authentifié" };
  }

  const isAdmin = user.app_metadata?.role === "admin";
  const accountUserId = await resolveAccountUserId(supabase, user.id);
  const targetUserId = isAdmin ? userId : accountUserId;

  if (!isAdmin && userId !== accountUserId && userId !== user.id) {
    return { error: "Non autorisé" };
  }

  const adminClient = getAdminClient();
  const resolvedTargetId = await resolveAccountUserId(adminClient, targetUserId);
  const error = await persistExpiredCreditsPotPreference(
    adminClient,
    resolvedTargetId,
    refuse,
  );

  if (error) {
    return { error };
  }

  revalidatePath("/account");
  revalidatePath(`/admin/users/${userId}`);
  revalidatePath(`/admin/users/${resolvedTargetId}`);
  return { error: null };
}


