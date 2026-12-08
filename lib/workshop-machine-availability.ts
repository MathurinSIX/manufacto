import {
  addParisCalendarDays,
  formatParisDate,
  getParisWeekdayIndex,
  parseParisDateTime,
} from "@/lib/paris-time";
import {
  machinesForDiscipline,
  type WorkshopMachine,
  type WorkshopMachineId,
} from "@/lib/workshop-machines";

function reservationTouchesParisWeekday(
  start: Date,
  end: Date,
  weekdayIndex: number,
): boolean {
  if (!(end > start)) return false;

  let cursor = formatParisDate(start);
  const lastInstant = new Date(end.getTime() - 1);
  const endDate = formatParisDate(lastInstant);

  while (cursor <= endDate) {
    const noon = parseParisDateTime(cursor, "12:00");
    if (getParisWeekdayIndex(noon) === weekdayIndex) {
      const dayStart = parseParisDateTime(cursor, "00:00");
      const dayEnd = parseParisDateTime(addParisCalendarDays(cursor, 1), "00:00");
      if (start < dayEnd && end > dayStart) return true;
    }
    cursor = addParisCalendarDays(cursor, 1);
  }

  return false;
}

function reservationOverlapsParisClockWindow(
  start: Date,
  end: Date,
  weekdayIndex: number,
  windowStart: string,
  windowEnd: string,
): boolean {
  if (!(end > start)) return false;

  let cursor = formatParisDate(start);
  const lastInstant = new Date(end.getTime() - 1);
  const endDate = formatParisDate(lastInstant);

  while (cursor <= endDate) {
    const noon = parseParisDateTime(cursor, "12:00");
    if (getParisWeekdayIndex(noon) === weekdayIndex) {
      const windowOpen = parseParisDateTime(cursor, windowStart);
      const windowClose = parseParisDateTime(cursor, windowEnd);
      if (start < windowClose && end > windowOpen) return true;
    }
    cursor = addParisCalendarDays(cursor, 1);
  }

  return false;
}

/** Encadrée-only restrictions; autonomie (pratique libre) keeps all machines. */
export function isMachineReservableForPracticeSlot(params: {
  machineId: WorkshopMachineId;
  activityType: string | null | undefined;
  discipline: string | null | undefined;
  reservationStart: string;
  reservationEnd: string;
}): boolean {
  const { machineId, activityType, discipline, reservationStart, reservationEnd } =
    params;

  if (activityType !== "autonomie_encadree") {
    return true;
  }

  const start = new Date(reservationStart);
  const end = new Date(reservationEnd);
  const practiceDiscipline =
    discipline === "ceramique" || discipline === "menuiserie" ? discipline : null;

  if (machineId === "tour-potier" && practiceDiscipline === "ceramique") {
    return (
      !reservationTouchesParisWeekday(start, end, 3) &&
      !reservationTouchesParisWeekday(start, end, 4)
    );
  }

  if (machineId === "tour-bois" && practiceDiscipline === "menuiserie") {
    return !reservationOverlapsParisClockWindow(start, end, 4, "12:00", "16:00");
  }

  return true;
}

export function machinesReservableForPracticeSlot(params: {
  activityType: string | null | undefined;
  discipline: string | null | undefined;
  reservationStart: string | null | undefined;
  reservationEnd: string | null | undefined;
}): WorkshopMachine[] {
  const base = machinesForDiscipline(params.discipline);
  if (!params.reservationStart || !params.reservationEnd) {
    return base;
  }

  return base.filter((machine) =>
    isMachineReservableForPracticeSlot({
      machineId: machine.id,
      activityType: params.activityType,
      discipline: params.discipline,
      reservationStart: params.reservationStart,
      reservationEnd: params.reservationEnd,
    }),
  );
}