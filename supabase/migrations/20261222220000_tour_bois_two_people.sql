-- The wood lathe can be reserved by 2 people on the same practice slot.
-- Other workshop machines stay exclusive to 1 person.

CREATE OR REPLACE FUNCTION private.workshop_machine_capacity(p_machine text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_machine = 'tour-bois' THEN 2 ELSE 1 END;
$$;

REVOKE ALL ON FUNCTION private.workshop_machine_capacity(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.workshop_machine_occupancy(
  p_machine text,
  p_start timestamptz,
  p_end timestamptz,
  p_discipline text,
  p_exclude_registration_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  hour_start timestamptz;
  hour_end timestamptz;
  hour_occupancy integer;
  max_occupancy integer := 0;
BEGIN
  IF p_machine IS NULL OR p_start IS NULL OR p_end IS NULL OR p_end <= p_start THEN
    RETURN 0;
  END IF;

  hour_start := p_start;
  WHILE hour_start < p_end LOOP
    hour_end := LEAST(hour_start + interval '1 hour', p_end);

    SELECT COALESCE(
      SUM(
        CASE
          WHEN p_machine = 'tour-bois' THEN GREATEST(COALESCE(r.participant_count, 1), 1)
          ELSE 1
        END
      ),
      0
    )
    INTO hour_occupancy
    FROM public.registration r
    JOIN public.session s ON s.id = r.session_id
    JOIN public.activity a ON a.id = s.activity_id
    WHERE r.id IS DISTINCT FROM p_exclude_registration_id
      AND r.reserved_start_ts IS NOT NULL
      AND r.reserved_end_ts IS NOT NULL
      AND r.reserved_start_ts < hour_end
      AND r.reserved_end_ts > hour_start
      AND p_machine = ANY (r.reserved_machines)
      AND private.registration_is_active(r.id)
      AND a.type IN ('autonomie', 'autonomie_encadree')
      AND private.practice_discipline(a.discipline, a.name) = p_discipline;

    max_occupancy := GREATEST(max_occupancy, hour_occupancy);
    hour_start := hour_start + interval '1 hour';
  END LOOP;

  RETURN max_occupancy;
END;
$$;

REVOKE ALL ON FUNCTION private.workshop_machine_occupancy(text, timestamptz, timestamptz, text, uuid) FROM PUBLIC;

DROP FUNCTION IF EXISTS public.workshop_machines_taken(timestamptz, timestamptz, text);
DROP FUNCTION IF EXISTS private.workshop_machines_taken(timestamptz, timestamptz, text);

CREATE OR REPLACE FUNCTION private.workshop_machines_taken(
  p_start timestamptz,
  p_end timestamptz,
  p_discipline text,
  p_participant_count integer DEFAULT 1
)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(array_agg(machine ORDER BY machine), ARRAY[]::text[])
  FROM (
    SELECT DISTINCT unnest(r.reserved_machines) AS machine
    FROM public.registration r
    JOIN public.session s ON s.id = r.session_id
    JOIN public.activity a ON a.id = s.activity_id
    WHERE p_start IS NOT NULL
      AND p_end IS NOT NULL
      AND p_end > p_start
      AND r.reserved_start_ts IS NOT NULL
      AND r.reserved_end_ts IS NOT NULL
      AND r.reserved_start_ts < p_end
      AND r.reserved_end_ts > p_start
      AND cardinality(r.reserved_machines) > 0
      AND private.registration_is_active(r.id)
      AND a.type IN ('autonomie', 'autonomie_encadree')
      AND private.practice_discipline(a.discipline, a.name) = p_discipline
  ) reserved
  WHERE private.workshop_machine_occupancy(
    reserved.machine,
    p_start,
    p_end,
    p_discipline,
    NULL
  ) + CASE
    WHEN reserved.machine = 'tour-bois' THEN GREATEST(COALESCE(p_participant_count, 1), 1)
    ELSE 1
  END > private.workshop_machine_capacity(reserved.machine);
$$;

REVOKE ALL ON FUNCTION private.workshop_machines_taken(timestamptz, timestamptz, text, integer) FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO anon, authenticated;
GRANT EXECUTE ON FUNCTION private.workshop_machines_taken(timestamptz, timestamptz, text, integer) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.workshop_machines_taken(
  p_start timestamptz,
  p_end timestamptz,
  p_discipline text,
  p_participant_count integer DEFAULT 1
)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, private
AS $$
  SELECT private.workshop_machines_taken(
    p_start,
    p_end,
    p_discipline,
    p_participant_count
  );
$$;

REVOKE ALL ON FUNCTION public.workshop_machines_taken(timestamptz, timestamptz, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workshop_machines_taken(timestamptz, timestamptz, text, integer) TO anon, authenticated;

CREATE OR REPLACE FUNCTION private.workshop_machine_remaining(
  p_start timestamptz,
  p_end timestamptz,
  p_discipline text
)
RETURNS TABLE(machine text, remaining integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    machines.machine,
    GREATEST(
      private.workshop_machine_capacity(machines.machine)
        - private.workshop_machine_occupancy(
          machines.machine,
          p_start,
          p_end,
          p_discipline,
          NULL
        ),
      0
    ) AS remaining
  FROM (
    SELECT unnest(
      CASE
        WHEN p_discipline = 'menuiserie' THEN ARRAY['tour-bois', 'scie-format', 'degau-rabot']
        WHEN p_discipline = 'ceramique' THEN ARRAY['tour-potier']
        ELSE ARRAY[]::text[]
      END
    ) AS machine
  ) machines
  WHERE p_start IS NOT NULL
    AND p_end IS NOT NULL
    AND p_end > p_start;
$$;

REVOKE ALL ON FUNCTION private.workshop_machine_remaining(timestamptz, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.workshop_machine_remaining(timestamptz, timestamptz, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.workshop_machine_remaining(
  p_start timestamptz,
  p_end timestamptz,
  p_discipline text
)
RETURNS TABLE(machine text, remaining integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, private
AS $$
  SELECT *
  FROM private.workshop_machine_remaining(p_start, p_end, p_discipline);
$$;

REVOKE ALL ON FUNCTION public.workshop_machine_remaining(timestamptz, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workshop_machine_remaining(timestamptz, timestamptz, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION private.enforce_workshop_machine_exclusivity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  activity_discipline text;
  activity_type text;
  machine_id text;
  requested_count integer;
  occupancy integer;
  capacity integer;
BEGIN
  IF NEW.reserved_machines IS NULL OR cardinality(NEW.reserved_machines) = 0 THEN
    RETURN NEW;
  END IF;

  IF cardinality(NEW.reserved_machines) > 1 THEN
    RAISE EXCEPTION 'Vous ne pouvez réserver qu''une seule machine sur un même créneau';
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

  SELECT machine INTO machine_id
  FROM (
    SELECT unnest(r.reserved_machines) AS machine
    FROM public.registration r
    WHERE r.user_id = NEW.user_id
      AND r.id IS DISTINCT FROM NEW.id
      AND r.reserved_start_ts < NEW.reserved_end_ts
      AND r.reserved_end_ts > NEW.reserved_start_ts
      AND cardinality(r.reserved_machines) > 0
      AND private.registration_is_active(r.id)
  ) taken
  LIMIT 1;

  IF machine_id IS NOT NULL THEN
    RAISE EXCEPTION 'Vous avez déjà une machine réservée sur ce créneau';
  END IF;

  FOREACH machine_id IN ARRAY (
    SELECT ARRAY(
      SELECT DISTINCT machine
      FROM unnest(NEW.reserved_machines) AS machine
      ORDER BY machine
    )
  ) LOOP
    PERFORM pg_advisory_xact_lock(
      hashtext('workshop_machine:' || activity_discipline || ':' || machine_id)
    );

    occupancy := private.workshop_machine_occupancy(
      machine_id,
      NEW.reserved_start_ts,
      NEW.reserved_end_ts,
      activity_discipline,
      NEW.id
    );
    capacity := private.workshop_machine_capacity(machine_id);
    requested_count := CASE
      WHEN machine_id = 'tour-bois' THEN GREATEST(COALESCE(NEW.participant_count, 1), 1)
      ELSE 1
    END;

    IF occupancy + requested_count > capacity THEN
      IF machine_id = 'tour-bois' THEN
        RAISE EXCEPTION 'Le tour à bois n''a plus assez de places sur ce créneau';
      ELSE
        RAISE EXCEPTION 'Cette machine est déjà réservée sur ce créneau';
      END IF;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;
