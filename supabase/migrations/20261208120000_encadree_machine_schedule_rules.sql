-- Autonomie encadrée: restrict specific machines by Paris weekday/time.
-- Pratique libre (autonomie) is unchanged.

CREATE OR REPLACE FUNCTION private.paris_weekday_index(ts timestamptz)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE to_char(ts AT TIME ZONE 'Europe/Paris', 'Dy')
    WHEN 'Mon' THEN 0
    WHEN 'Tue' THEN 1
    WHEN 'Wed' THEN 2
    WHEN 'Thu' THEN 3
    WHEN 'Fri' THEN 4
    WHEN 'Sat' THEN 5
    WHEN 'Sun' THEN 6
    ELSE 0
  END;
$$;

CREATE OR REPLACE FUNCTION private.reservation_touches_paris_weekday(
  p_start timestamptz,
  p_end timestamptz,
  p_weekday integer
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  cursor_date date;
  end_date date;
  day_start timestamptz;
  day_end timestamptz;
BEGIN
  IF p_start IS NULL OR p_end IS NULL OR p_end <= p_start THEN
    RETURN false;
  END IF;

  cursor_date := (p_start AT TIME ZONE 'Europe/Paris')::date;
  end_date := ((p_end - interval '1 microsecond') AT TIME ZONE 'Europe/Paris')::date;

  WHILE cursor_date <= end_date LOOP
  day_start := (cursor_date::text || ' 00:00:00')::timestamp AT TIME ZONE 'Europe/Paris';
    day_end := day_start + interval '1 day';
    IF private.paris_weekday_index(day_start + interval '12 hours') = p_weekday
       AND p_start < day_end
       AND p_end > day_start THEN
      RETURN true;
    END IF;
    cursor_date := cursor_date + 1;
  END LOOP;

  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION private.reservation_overlaps_paris_clock_window(
  p_start timestamptz,
  p_end timestamptz,
  p_weekday integer,
  p_window_start time,
  p_window_end time
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  cursor_date date;
  end_date date;
  window_open timestamptz;
  window_close timestamptz;
BEGIN
  IF p_start IS NULL OR p_end IS NULL OR p_end <= p_start THEN
    RETURN false;
  END IF;

  cursor_date := (p_start AT TIME ZONE 'Europe/Paris')::date;
  end_date := ((p_end - interval '1 microsecond') AT TIME ZONE 'Europe/Paris')::date;

  WHILE cursor_date <= end_date LOOP
    IF private.paris_weekday_index(
      (cursor_date::text || ' 12:00:00')::timestamp AT TIME ZONE 'Europe/Paris'
    ) = p_weekday THEN
      window_open := (cursor_date::text || ' ' || p_window_start::text)::timestamp AT TIME ZONE 'Europe/Paris';
      window_close := (cursor_date::text || ' ' || p_window_end::text)::timestamp AT TIME ZONE 'Europe/Paris';
      IF p_start < window_close AND p_end > window_open THEN
        RETURN true;
      END IF;
    END IF;
    cursor_date := cursor_date + 1;
  END LOOP;

  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION private.encadree_machine_slot_forbidden(
  p_machine text,
  p_activity_discipline text,
  p_start timestamptz,
  p_end timestamptz
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_activity_discipline = 'ceramique'
      AND p_machine = 'tour-potier'
      AND (
        private.reservation_touches_paris_weekday(p_start, p_end, 3)
        OR private.reservation_touches_paris_weekday(p_start, p_end, 4)
      ) THEN true
    WHEN p_activity_discipline = 'menuiserie'
      AND p_machine = 'tour-bois'
      AND private.reservation_overlaps_paris_clock_window(
        p_start,
        p_end,
        4,
        time '12:00',
        time '16:00'
      ) THEN true
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_workshop_machine_exclusivity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  activity_discipline text;
  activity_type text;
  conflicting text;
  machine_id text;
BEGIN
  IF NEW.reserved_machines IS NULL OR cardinality(NEW.reserved_machines) = 0 THEN
    RETURN NEW;
  END IF;

  IF NEW.reserved_start_ts IS NULL OR NEW.reserved_end_ts IS NULL THEN
    RAISE EXCEPTION 'Une machine se réserve sur un créneau horaire';
  END IF;

  SELECT a.type, private.practice_discipline(a.discipline, a.name)
  INTO activity_type, activity_discipline
  FROM public.session s
  JOIN public.activity a ON a.id = s.activity_id
  WHERE s.id = NEW.session_id;

  IF activity_type NOT IN ('autonomie', 'autonomie_encadree') THEN
    RAISE EXCEPTION 'Ces machines se réservent en autonomie ou en autonomie encadrée';
  END IF;

  IF activity_discipline = 'ceramique'
     AND NOT (NEW.reserved_machines <@ ARRAY['tour-potier']::text[]) THEN
    RAISE EXCEPTION 'Cette machine n''est pas disponible en céramique';
  END IF;

  IF activity_discipline = 'menuiserie'
     AND NOT (
       NEW.reserved_machines <@ ARRAY['tour-bois', 'scie-format', 'degau-rabot']::text[]
     ) THEN
    RAISE EXCEPTION 'Cette machine n''est pas disponible en menuiserie';
  END IF;

  IF activity_discipline IS NULL THEN
    RAISE EXCEPTION 'Ces machines ne sont pas proposées sur cet atelier';
  END IF;

  IF activity_type = 'autonomie_encadree' THEN
    FOREACH machine_id IN ARRAY NEW.reserved_machines LOOP
      IF private.encadree_machine_slot_forbidden(
        machine_id,
        activity_discipline,
        NEW.reserved_start_ts,
        NEW.reserved_end_ts
      ) THEN
        IF machine_id = 'tour-potier' THEN
          RAISE EXCEPTION 'Le tour de potier n''est pas réservable en autonomie encadrée le jeudi et le vendredi';
        ELSIF machine_id = 'tour-bois' THEN
          RAISE EXCEPTION 'Le tour à bois n''est pas réservable en autonomie encadrée le vendredi entre 12h et 16h';
        ELSE
          RAISE EXCEPTION 'Cette machine n''est pas réservable sur ce créneau en autonomie encadrée';
        END IF;
      END IF;
    END LOOP;
  END IF;

  SELECT machine INTO conflicting
  FROM (
    SELECT unnest(r.reserved_machines) AS machine
    FROM public.registration r
    JOIN public.session s ON s.id = r.session_id
    JOIN public.activity a ON a.id = s.activity_id
    WHERE r.id IS DISTINCT FROM NEW.id
      AND r.reserved_start_ts < NEW.reserved_end_ts
      AND r.reserved_end_ts > NEW.reserved_start_ts
      AND r.reserved_machines && NEW.reserved_machines
      AND private.registration_is_active(r.id)
      AND a.type IN ('autonomie', 'autonomie_encadree')
      AND private.practice_discipline(a.discipline, a.name) = activity_discipline
  ) taken
  LIMIT 1;

  IF conflicting IS NOT NULL THEN
    RAISE EXCEPTION 'Cette machine est déjà réservée sur ce créneau';
  END IF;

  RETURN NEW;
END;
$$;