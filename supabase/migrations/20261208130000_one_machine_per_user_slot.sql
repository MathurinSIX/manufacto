-- One workshop machine per person on an overlapping slot.
-- Keeps the supervised-practice schedule rules from
-- 20261208120000_encadree_machine_schedule_rules.sql.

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

  SELECT machine INTO conflicting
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

  IF conflicting IS NOT NULL THEN
    RAISE EXCEPTION 'Vous avez déjà une machine réservée sur ce créneau';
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
