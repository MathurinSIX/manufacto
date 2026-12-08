"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Calendar, ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react";

import {
  getTodayCoursesWithSubscriptions,
  type TodayVisitor,
} from "@/app/admin/actions";
import { Button } from "@/components/ui/button";
import {
  addParisCalendarDays,
  formatParisDate,
  PARIS_TIMEZONE,
  parseParisDateTime,
} from "@/lib/paris-time";

function parseDateParam(value: string | null): string {
  if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  return formatParisDate(new Date());
}

function SameDayBadge() {
  return (
    <span className="inline-flex shrink-0 items-center rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-red-700">
      Jour J
    </span>
  );
}

function parseClockMinutes(clock: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Full-hour labels (14:00, 15:00, …) overlapping the visitor stay. */
function hourSlotsForVisitor(arrival: string, departure: string): string[] {
  const startMin = parseClockMinutes(arrival);
  const endMin = parseClockMinutes(departure);
  if (startMin === null || endMin === null || endMin <= startMin) {
    return [arrival];
  }

  const slots: string[] = [];
  const firstHour = Math.floor(startMin / 60);
  const lastHour = Math.floor((endMin - 1) / 60);

  for (let hour = firstHour; hour <= lastHour; hour += 1) {
    const hourStart = hour * 60;
    const hourEnd = hourStart + 60;
    if (startMin < hourEnd && endMin > hourStart) {
      slots.push(`${String(hour).padStart(2, "0")}:00`);
    }
  }

  return slots.length > 0 ? slots : [arrival];
}

function formatHourHeading(hourKey: string) {
  const minutes = parseClockMinutes(hourKey);
  if (minutes === null) return hourKey;
  const hours = Math.floor(minutes / 60);
  return `${hours}h00`;
}

function groupVisitorsByHour(visitors: TodayVisitor[]) {
  const byHour = new Map<string, TodayVisitor[]>();

  for (const visitor of visitors) {
    for (const hourKey of hourSlotsForVisitor(visitor.arrival, visitor.departure)) {
      const bucket = byHour.get(hourKey) ?? [];
      bucket.push(visitor);
      byHour.set(hourKey, bucket);
    }
  }

  return [...byHour.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([hourKey, hourVisitors]) => ({
      hourKey,
      hourLabel: formatHourHeading(hourKey),
      visitors: hourVisitors,
    }));
}

function formatCompanionsLabel(participantCount: number) {
  const companions = participantCount - 1;
  if (companions < 1) return null;
  return companions === 1
    ? "1 personne avec"
    : `${companions} personnes avec`;
}

function VisitorPresenceRow({
  visitor,
  showTimeRange,
}: {
  visitor: TodayVisitor;
  showTimeRange?: boolean;
}) {
  const companionsLabel =
    visitor.participantCount != null && visitor.participantCount > 1
      ? formatCompanionsLabel(visitor.participantCount)
      : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="truncate font-medium">{visitor.name}</p>
          <ReservedMachinesBadges labels={visitor.reservedMachineLabels} />
          {visitor.isSameDayBooking ? <SameDayBadge /> : null}
        </div>
        {companionsLabel ? (
          <p className="text-xs text-muted-foreground">{companionsLabel}</p>
        ) : null}
        <p className="truncate text-xs text-muted-foreground">
          {visitor.activity_name}
          {visitor.email
            ? ` · ${visitor.email}`
            : visitor.phone
              ? ` · ${visitor.phone}`
              : ""}
        </p>
      </div>
      {showTimeRange ? (
        <p className="shrink-0 text-sm tabular-nums text-muted-foreground">
          {visitor.arrival} – {visitor.departure}
        </p>
      ) : null}
    </div>
  );
}

function ReservedMachinesBadges({ labels }: { labels: string[] }) {
  if (labels.length === 0) return null;

  return (
    <span className="inline-flex flex-wrap gap-1">
      {labels.map((label) => (
        <span
          key={label}
          className="inline-flex shrink-0 items-center rounded-md border border-amber-500/35 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-950"
        >
          {label}
        </span>
      ))}
    </span>
  );
}

export function AdminTodayTab() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [selectedDate, setSelectedDate] = useState(() =>
    parseDateParam(searchParams.get("date")),
  );
  const [visitors, setVisitors] = useState<TodayVisitor[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedDate(parseDateParam(searchParams.get("date")));
  }, [searchParams]);

  const syncDateToUrl = useCallback(
    (date: string) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("tab", "today");
      if (date === formatParisDate(new Date())) {
        params.delete("date");
      } else {
        params.set("date", date);
      }
      setTimeout(() => {
        router.replace(`/admin?${params.toString()}`, { scroll: false });
      }, 0);
    },
    [router, searchParams],
  );

  const loadData = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const result = await getTodayCoursesWithSubscriptions(selectedDate);
        if (result.error) {
          setError(result.error);
        } else {
          setVisitors(result.visitors ?? []);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Une erreur s'est produite");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [selectedDate],
  );

  useEffect(() => {
    loadData();
  }, [loadData]);

  const navigateDay = (direction: "prev" | "next") => {
    const nextDate = addParisCalendarDays(
      selectedDate,
      direction === "next" ? 1 : -1,
    );
    setSelectedDate(nextDate);
    syncDateToUrl(nextDate);
  };

  const goToToday = () => {
    const today = formatParisDate(new Date());
    setSelectedDate(today);
    syncDateToUrl(today);
  };

  const isToday = selectedDate === formatParisDate(new Date());

  const fullDateFormatter = new Intl.DateTimeFormat("fr-FR", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: PARIS_TIMEZONE,
  });

  const formatDate = (dateKey: string) =>
    fullDateFormatter.format(parseParisDateTime(dateKey, "12:00"));

  const visitorsByHour = useMemo(() => groupVisitorsByHour(visitors), [visitors]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="h-6 w-6 animate-spin" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-lg font-semibold">Aujourd&apos;hui</h3>
          <p className="text-sm text-muted-foreground">
            Cours, pratique libre et visiteurs avec au moins une inscription
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!isToday ? (
            <Button type="button" size="sm" onClick={goToToday}>
              <Calendar className="mr-2 h-4 w-4" />
              Aujourd&apos;hui
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => loadData(true)}
            disabled={refreshing}
          >
          {refreshing ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="mr-2 h-4 w-4" />
          )}
          Actualiser
          </Button>
        </div>
      </div>

      <div className="flex items-center justify-between rounded-lg border bg-muted/50 p-4">
        <Button variant="outline" size="sm" onClick={() => navigateDay("prev")}>
          <ChevronLeft className="mr-2 h-4 w-4" />
          jour précédent
        </Button>
        <div className="text-center">
          <p className="font-semibold capitalize">{formatDate(selectedDate)}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => navigateDay("next")}>
          jour suivant
          <ChevronRight className="ml-2 h-4 w-4" />
        </Button>
      </div>

      {error ? (
        <div className="rounded-md bg-destructive/10 p-4 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {visitors.length > 0 ? (
        <div className="space-y-3">
          <div>
            <h4 className="text-sm font-semibold">Présents à l&apos;atelier</h4>
            <p className="text-xs text-muted-foreground">
              Arrivée et départ prévus ({visitors.length} personne
              {visitors.length > 1 ? "s" : ""})
            </p>
          </div>
          <div className="space-y-4">
            {visitorsByHour.map(({ hourKey, hourLabel, visitors: hourVisitors }) => (
              <section key={hourKey} className="overflow-hidden rounded-lg border">
                <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-2">
                  <h5 className="text-sm font-semibold tabular-nums">{hourLabel}</h5>
                  <span className="text-xs text-muted-foreground">
                    {hourVisitors.length} inscription
                    {hourVisitors.length > 1 ? "s" : ""}
                  </span>
                </div>
                <div className="divide-y">
                  {hourVisitors.map((visitor, index) => (
                    <VisitorPresenceRow
                      key={`${hourKey}-${visitor.name}-${visitor.activity_name}-${visitor.arrival}-${index}`}
                      visitor={visitor}
                      showTimeRange={
                        visitor.arrival !== hourKey ||
                        hourSlotsForVisitor(visitor.arrival, visitor.departure).length > 1
                      }
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      ) : (
        <div className="rounded-lg border py-12 text-center text-muted-foreground">
          <p>Aucune inscription prévue pour ce jour</p>
        </div>
      )}
    </div>
  );
}
