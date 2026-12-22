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
