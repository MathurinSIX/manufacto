import { getParisWeekdayIndex } from "@/lib/paris-time";

export const WORKSHOP_MACHINE_IDS = [
  "tour-potier",
  "tour-bois",
  "scie-format",
  "degau-rabot",
] as const;

export type WorkshopMachineId = (typeof WORKSHOP_MACHINE_IDS)[number];

export type WorkshopMachine = {
  id: WorkshopMachineId;
  label: string;
  discipline: "ceramique" | "menuiserie";
};

export const WORKSHOP_MACHINES: WorkshopMachine[] = [
  { id: "tour-potier", label: "Tour de potier", discipline: "ceramique" },
  { id: "tour-bois", label: "Tour à bois", discipline: "menuiserie" },
  { id: "scie-format", label: "Scie à format", discipline: "menuiserie" },
  { id: "degau-rabot", label: "Dégau / rabo", discipline: "menuiserie" },
];

const MACHINE_ID_SET = new Set<string>(WORKSHOP_MACHINE_IDS);
const POTTER_WHEEL_ID = "tour-potier";
/** Thursday and Friday, Monday = 0. */
const POTTER_WHEEL_CLOSED_WEEKDAYS = new Set([3, 4]);

function rangeIncludesParisWeekday(
  start: Date,
  end: Date,
  weekdays: ReadonlySet<number>,
) {
  const hourMs = 60 * 60 * 1000;
  if (!(end.getTime() > start.getTime())) return false;
  for (let timestamp = start.getTime(); timestamp < end.getTime(); timestamp += hourMs) {
    if (weekdays.has(getParisWeekdayIndex(new Date(timestamp)))) {
      return true;
    }
  }
  return weekdays.has(getParisWeekdayIndex(new Date(end.getTime() - 1)));
}

/**
 * The potter's wheel stays bookable in full autonomy. In supervised ceramics
 * it is closed on Thursday and Friday.
 */
export function isPotterWheelUnavailable(input: {
  activityType: string | null | undefined;
  machineId: string;
  rangeStart: Date;
  rangeEnd: Date;
}) {
  if (input.machineId !== POTTER_WHEEL_ID) return false;
  if (input.activityType !== "autonomie_encadree") return false;
  return rangeIncludesParisWeekday(
    input.rangeStart,
    input.rangeEnd,
    POTTER_WHEEL_CLOSED_WEEKDAYS,
  );
}

export function isWorkshopMachineId(value: string): value is WorkshopMachineId {
  return MACHINE_ID_SET.has(value);
}

export function machinesForDiscipline(
  discipline: string | null | undefined,
): WorkshopMachine[] {
  if (discipline !== "ceramique" && discipline !== "menuiserie") {
    return [];
  }

  return WORKSHOP_MACHINES.filter((machine) => machine.discipline === discipline);
}

/** How many people can reserve this machine on the same overlapping slot. */
export function workshopMachineCapacity(machineId: string): number {
  return machineId === "tour-bois" ? 2 : 1;
}

export function machineLabel(id: string) {
  return WORKSHOP_MACHINES.find((machine) => machine.id === id)?.label ?? id;
}

/** Labels for workshop machines reserved on a booking, in stable display order. */
export function formatReservedMachineLabels(
  machineIds: string[] | null | undefined,
): string[] {
  if (!machineIds?.length) return [];

  const labels: string[] = [];
  for (const id of WORKSHOP_MACHINE_IDS) {
    if (machineIds.includes(id)) {
      labels.push(machineLabel(id));
    }
  }
  return labels;
}
