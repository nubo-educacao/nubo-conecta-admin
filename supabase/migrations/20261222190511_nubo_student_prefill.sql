-- NUB-RD-99: dados da lista importada para adiantar o cadastro do aluno Nubo.
--
-- Os dados ficam fora da whitelist e fora do alcance de qualquer cliente. O app só
-- enxerga duas RPCs: uma diz quais campos existem, sem valores; a outra registra a
-- resposta e, só no aceite, devolve os valores da própria pessoa.

CREATE TABLE IF NOT EXISTS public.nubo_student_import (
  phone_number text PRIMARY KEY
    REFERENCES public.nubo_student_whitelist (phone_number) ON DELETE CASCADE,
  full_name text,
  birth_date date,
  education text,
  school_type text,
  -- Telefone repetido com dados diferentes (irmãos, responsável): não oferece nada.
  is_ambiguous boolean NOT NULL DEFAULT false,
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.nubo_prefill_responses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (decision IN ('accepted', 'declined')),
  text_version text NOT NULL,
  fields text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nubo_prefill_responses_user_idx
  ON public.nubo_prefill_responses (user_id);

ALTER TABLE public.nubo_student_import ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nubo_prefill_responses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.nubo_student_import, public.nubo_prefill_responses
  FROM PUBLIC, anon, authenticated;

-- Data ISO válida e plausível, ou NULL.
CREATE OR REPLACE FUNCTION public.nubo_parse_birth_date(p_value text) RETURNS date
LANGUAGE plpgsql STABLE
SET search_path = ''
AS $$
DECLARE
  v date;
BEGIN
  IF p_value IS NULL OR p_value !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RETURN NULL;
  END IF;
  v := p_value::date;
  RETURN CASE WHEN v BETWEEN DATE '1900-01-01' AND current_date THEN v END;
EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.import_nubo_students(students jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inserted integer;
  v_valid integer;
  v_rejected jsonb;
  v_updated integer;
  v_with_data integer;
  v_ambiguous integer;
BEGIN
  IF NOT public.is_backoffice_admin() THEN
    RAISE EXCEPTION 'import_nubo_students: acesso restrito ao backoffice'
      USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(students) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'import_nubo_students: lista inválida' USING ERRCODE = '22023';
  END IF;

  WITH src AS (
    SELECT coalesce(e.item->>'line', e.ord::text) AS line, e.ord,
           public.normalize_br_phone(e.item->>'Phone') AS phone
      FROM jsonb_array_elements(students) WITH ORDINALITY AS e(item, ord)
  ), valid AS (
    SELECT DISTINCT phone FROM src WHERE phone IS NOT NULL
  ), ins AS (
    INSERT INTO public.nubo_student_whitelist (phone_number)
    SELECT phone FROM valid
    ON CONFLICT (phone_number) DO NOTHING
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM ins),
         (SELECT count(*) FROM valid),
         (SELECT coalesce(jsonb_agg(line ORDER BY ord), '[]'::jsonb) FROM src WHERE phone IS NULL)
    INTO v_inserted, v_valid, v_rejected;

  -- Só linhas com dados: reimportar uma lista só de telefones não apaga o que já existe.
  -- Os valores aceitos são os mesmos do MatchOnboardingForm, inclusive o erro
  -- histórico 'Pós-Gradução'. Qualquer outro valor é descartado.
  WITH src AS (
    SELECT public.normalize_br_phone(e.item->>'Phone') AS phone,
           nullif(left(btrim(regexp_replace(e.item->>'full_name', '\s+', ' ', 'g')), 200), '') AS full_name,
           public.nubo_parse_birth_date(e.item->>'birth_date') AS birth_date,
           CASE WHEN e.item->>'education' IN (
             'Ensino Fundamental', 'Ensino Médio Incompleto', 'Ensino Médio Completo',
             'Ensino Superior Incompleto', 'Ensino Superior Completo', 'Pós-Gradução'
           ) THEN e.item->>'education' END AS education,
           CASE WHEN e.item->>'school_type' IN (
             'Escola pública', 'Escola particular com bolsa 100%',
             'Escola particular com bolsa parcial', 'Escola particular sem bolsa'
           ) AND e.item->>'education' IS DISTINCT FROM 'Ensino Fundamental'
             THEN e.item->>'school_type' END AS school_type
      FROM jsonb_array_elements(students) AS e(item)
  ), variants AS (
    SELECT DISTINCT phone, full_name, birth_date, education, school_type
      FROM src
     WHERE phone IS NOT NULL
       AND num_nonnulls(full_name, birth_date, education, school_type) > 0
  ), ranked AS (
    SELECT v.*, count(*) OVER (PARTITION BY phone) > 1 AS ambiguous,
           row_number() OVER (PARTITION BY phone) AS rn
      FROM variants v
  ), saved AS (
    INSERT INTO public.nubo_student_import AS i
      (phone_number, full_name, birth_date, education, school_type, is_ambiguous)
    SELECT phone,
           CASE WHEN NOT ambiguous THEN full_name END,
           CASE WHEN NOT ambiguous THEN birth_date END,
           CASE WHEN NOT ambiguous THEN education END,
           CASE WHEN NOT ambiguous THEN school_type END,
           ambiguous
      FROM ranked WHERE rn = 1
    ON CONFLICT (phone_number) DO UPDATE SET
      full_name = excluded.full_name,
      birth_date = excluded.birth_date,
      education = excluded.education,
      school_type = excluded.school_type,
      is_ambiguous = excluded.is_ambiguous,
      imported_at = now()
    RETURNING is_ambiguous
  )
  SELECT count(*) FILTER (WHERE NOT is_ambiguous), count(*) FILTER (WHERE is_ambiguous)
    INTO v_with_data, v_ambiguous
    FROM saved;

  UPDATE public.user_profiles p
     SET is_nubo_student = true
    FROM auth.users u
    JOIN public.nubo_student_whitelist w
      ON w.phone_number = public.normalize_br_phone(u.phone, true)
   WHERE p.id = u.id
     AND p.is_nubo_student IS NOT TRUE;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN jsonb_build_object(
    'imported_whitelist_entries', v_inserted,
    'already_listed', v_valid - v_inserted,
    'rejected_lines', v_rejected,
    'entries_with_data', v_with_data,
    'ambiguous_phones', v_ambiguous,
    'updated_existing_profiles', v_updated
  );
END;
$$;

-- Linha da lista que pode ser oferecida à pessoa, ou nenhuma. Uso interno das RPCs.
-- is_nubo_student não entra aqui: é marca de relatório, não autorização.
CREATE OR REPLACE FUNCTION public.nubo_prefill_candidate(p_user uuid)
RETURNS SETOF public.nubo_student_import
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT i.*
    FROM auth.users u
    JOIN public.nubo_student_import i
      ON i.phone_number = public.normalize_br_phone(u.phone, true)
   WHERE u.id = p_user
     AND u.phone_confirmed_at IS NOT NULL
     AND NOT i.is_ambiguous
     AND (i.birth_date IS NULL OR i.birth_date <= (current_date - interval '12 years')::date)
     AND NOT EXISTS (
       SELECT 1 FROM public.user_profiles p WHERE p.id = u.id AND p.isdependent IS TRUE)
     AND NOT EXISTS (
       SELECT 1 FROM public.nubo_prefill_responses r
        WHERE r.user_id = u.id AND r.decision = 'declined')
$$;

CREATE OR REPLACE FUNCTION public.get_my_nubo_prefill_offer() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('fields', coalesce((
    SELECT to_jsonb(array_remove(ARRAY[
             CASE WHEN c.full_name IS NOT NULL THEN 'full_name' END,
             CASE WHEN c.birth_date IS NOT NULL THEN 'birth_date' END,
             CASE WHEN c.education IS NOT NULL THEN 'education' END,
             CASE WHEN c.school_type IS NOT NULL THEN 'school_type' END
           ], NULL))
      FROM public.nubo_prefill_candidate(auth.uid()) c
  ), '[]'::jsonb))
$$;

-- Devolve os valores no aceite; NULL na recusa ou se não houver mais oferta.
CREATE OR REPLACE FUNCTION public.respond_my_nubo_prefill(p_accept boolean, p_text_version text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.nubo_student_import;
  v_data jsonb;
BEGIN
  IF p_accept IS NULL OR p_text_version IS NULL OR p_text_version !~ '^[a-z0-9._-]{1,40}$' THEN
    RAISE EXCEPTION 'respond_my_nubo_prefill: resposta inválida' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row FROM public.nubo_prefill_candidate(auth.uid());
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_data := jsonb_strip_nulls(jsonb_build_object(
    'full_name', v_row.full_name,
    'birth_date', v_row.birth_date,
    'education', v_row.education,
    'school_type', v_row.school_type
  ));

  INSERT INTO public.nubo_prefill_responses (user_id, decision, text_version, fields)
  VALUES (
    auth.uid(),
    CASE WHEN p_accept THEN 'accepted' ELSE 'declined' END,
    p_text_version,
    ARRAY(SELECT jsonb_object_keys(v_data))
  );

  RETURN CASE WHEN p_accept THEN v_data END;
END;
$$;

REVOKE ALL ON FUNCTION public.nubo_parse_birth_date(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nubo_prefill_candidate(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_my_nubo_prefill_offer() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.respond_my_nubo_prefill(boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_nubo_prefill_offer() TO authenticated;
GRANT EXECUTE ON FUNCTION public.respond_my_nubo_prefill(boolean, text) TO authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'partner') THEN
    REVOKE ALL ON TABLE public.nubo_student_import, public.nubo_prefill_responses FROM partner;
    REVOKE ALL ON FUNCTION public.nubo_parse_birth_date(text) FROM partner;
    REVOKE ALL ON FUNCTION public.nubo_prefill_candidate(uuid) FROM partner;
    REVOKE ALL ON FUNCTION public.get_my_nubo_prefill_offer() FROM partner;
    REVOKE ALL ON FUNCTION public.respond_my_nubo_prefill(boolean, text) FROM partner;
  END IF;
END $$;
