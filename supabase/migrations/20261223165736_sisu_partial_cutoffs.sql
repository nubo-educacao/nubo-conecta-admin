-- NUB-RD-102 (RF-11.9): nota de corte parcial do SiSU durante as inscrições.
--
-- A parcial fica fora de opportunities.cutoff_score de propósito: não é nota definitiva
-- e não pode ser confundida com ela pelo match, pelo catálogo ou pela importação final.
-- Uma coleta só aparece para o aluno depois de publicada.

CREATE TABLE public.sisu_partial_collections (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id     uuid NOT NULL REFERENCES public.programs (id) ON DELETE CASCADE,
  source         text NOT NULL CHECK (char_length(btrim(source)) BETWEEN 2 AND 80),
  collected_at   timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'loading' CHECK (status IN ('loading', 'published', 'withdrawn')),
  rows_received  integer NOT NULL DEFAULT 0,
  rows_no_score  integer NOT NULL DEFAULT 0,
  rows_unmatched integer NOT NULL DEFAULT 0,
  created_by     uuid DEFAULT auth.uid(),
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz
);
CREATE INDEX idx_sisu_partial_collections_program
  ON public.sisu_partial_collections (program_id, collected_at DESC);

CREATE TABLE public.sisu_partial_cutoffs (
  opportunity_id uuid NOT NULL REFERENCES public.opportunities (id) ON DELETE CASCADE,
  collection_id  uuid NOT NULL REFERENCES public.sisu_partial_collections (id) ON DELETE CASCADE,
  cutoff_score   numeric(6, 2) NOT NULL CHECK (cutoff_score > 0 AND cutoff_score <= 1000),
  PRIMARY KEY (opportunity_id, collection_id)
);
CREATE INDEX idx_sisu_partial_cutoffs_collection ON public.sisu_partial_cutoffs (collection_id);

-- Sem ele, casar 5000 linhas só pelo código do curso passa de 20 s e estoura o tempo da API.
CREATE INDEX IF NOT EXISTS idx_courses_course_code ON public.courses (course_code);

-- Mesmo público da tela de Importação, mais o service_role para uma coleta automática futura.
CREATE FUNCTION public.can_load_sisu_partial() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'service_role'
      OR public.is_backoffice_admin()
      OR public.has_permission('Dashboard');
$$;

ALTER TABLE public.sisu_partial_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sisu_partial_cutoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sisu_partial_collections, public.sisu_partial_cutoffs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.sisu_partial_collections TO authenticated;
CREATE POLICY sisu_partial_collections_team ON public.sisu_partial_collections
  FOR SELECT TO authenticated USING (public.can_load_sisu_partial());

CREATE FUNCTION public.start_sisu_partial(p_program_id uuid, p_source text, p_collected_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF NOT public.can_load_sisu_partial() THEN
    RAISE EXCEPTION 'Sem permissão para carregar notas parciais' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.programs WHERE id = p_program_id AND type = 'sisu') THEN
    RAISE EXCEPTION 'Ciclo do SiSU não encontrado' USING ERRCODE = '22023';
  END IF;
  -- 5 minutos de folga para diferença de relógio.
  IF p_collected_at IS NULL OR p_collected_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'O horário da coleta não pode estar no futuro' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.sisu_partial_collections (program_id, source, collected_at)
  VALUES (p_program_id, btrim(p_source), p_collected_at)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- p_rows: [{course, shift, modality, score, ies?, campus?}], com os textos do MEC.
-- O código do curso se repete entre campi, então ies e campus desempatam. O que continuar
-- ambíguo volta como não encontrado: nota no curso errado é pior que nota ausente.
CREATE FUNCTION public.add_sisu_partial_rows(p_collection_id uuid, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_program public.programs%ROWTYPE;
  v_result  jsonb;
BEGIN
  IF NOT public.can_load_sisu_partial() THEN
    RAISE EXCEPTION 'Sem permissão para carregar notas parciais' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) > 5000 THEN
    RAISE EXCEPTION 'Envie uma lista de até 5000 linhas' USING ERRCODE = '22023';
  END IF;
  SELECT p.* INTO v_program
    FROM public.sisu_partial_collections c
    JOIN public.programs p ON p.id = c.program_id
   WHERE c.id = p_collection_id AND c.status = 'loading'
     FOR UPDATE OF c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Coleta não encontrada ou já encerrada' USING ERRCODE = '22023';
  END IF;

  WITH raw AS (
    SELECT t.n, t.r,
           replace(btrim(t.r ->> 'course'), '.', '') AS course,
           lower(btrim(t.r ->> 'shift')) AS shift,
           lower(regexp_replace(btrim(t.r ->> 'modality'), '\s+', ' ', 'g')) AS modality,
           nullif(replace(btrim(t.r ->> 'ies'), '.', ''), '') AS ies,
           nullif(lower(btrim(t.r ->> 'campus')), '') AS campus,
           replace(btrim(coalesce(t.r ->> 'score', '')), ',', '.') AS score
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(r, n)
  ), parsed AS (
    SELECT raw.*,
           CASE WHEN score ~ '^\d{1,4}(\.\d+)?$' THEN round(score::numeric, 2) END AS value,
           score IN ('', '-') OR score ~ '^0+(\.0+)?$' AS no_score
      FROM raw
  ), candidates AS (
    SELECT p.n, p.value, o.id AS opportunity_id, count(*) OVER (PARTITION BY p.n) AS options
      FROM parsed p
      JOIN public.courses c ON c.course_code = p.course
      JOIN public.campus ca ON ca.id = c.campus_id
      JOIN public.institutions i ON i.id = ca.institution_id
      JOIN public.opportunities o
        ON o.course_id = c.id
       AND o.opportunity_type = 'sisu'
       AND o.year = v_program.cycle_year
       AND o.semester = v_program.cycle_semester
       AND lower(btrim(o.shift)) = p.shift
       AND lower(regexp_replace(btrim(o.concurrency_type), '\s+', ' ', 'g')) = p.modality
     WHERE p.value > 0 AND p.value <= 1000
       AND (p.ies IS NULL OR i.external_code = p.ies)
       AND (p.campus IS NULL OR lower(btrim(ca.name)) = p.campus)
  ), saved AS (
    INSERT INTO public.sisu_partial_cutoffs (opportunity_id, collection_id, cutoff_score)
    SELECT opportunity_id, p_collection_id, max(value)
      FROM candidates WHERE options = 1
     GROUP BY opportunity_id
    ON CONFLICT (opportunity_id, collection_id)
      DO UPDATE SET cutoff_score = greatest(sisu_partial_cutoffs.cutoff_score, EXCLUDED.cutoff_score)
    RETURNING 1
  ), missed AS (
    SELECT p.n, p.r FROM parsed p
     WHERE NOT p.no_score
       AND NOT EXISTS (SELECT 1 FROM candidates k WHERE k.n = p.n AND k.options = 1)
  )
  SELECT jsonb_build_object(
           'received', (SELECT count(*) FROM parsed),
           'saved', (SELECT count(*) FROM saved),
           'no_score', (SELECT count(*) FROM parsed WHERE no_score),
           'unmatched', (SELECT count(*) FROM missed),
           'examples', coalesce((SELECT jsonb_agg(x.r ORDER BY x.n)
                                   FROM (SELECT * FROM missed ORDER BY n LIMIT 5) x), '[]'::jsonb))
    INTO v_result;

  UPDATE public.sisu_partial_collections
     SET rows_received  = rows_received  + (v_result ->> 'received')::integer,
         rows_no_score  = rows_no_score  + (v_result ->> 'no_score')::integer,
         rows_unmatched = rows_unmatched + (v_result ->> 'unmatched')::integer
   WHERE id = p_collection_id;
  RETURN v_result;
END;
$$;

CREATE FUNCTION public.publish_sisu_partial(p_collection_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.can_load_sisu_partial() THEN
    RAISE EXCEPTION 'Sem permissão para publicar notas parciais' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sisu_partial_cutoffs WHERE collection_id = p_collection_id) THEN
    RAISE EXCEPTION 'A coleta não tem nenhuma nota para publicar' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sisu_partial_collections
     SET status = 'published', published_at = now()
   WHERE id = p_collection_id AND status = 'loading';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Coleta não encontrada ou já encerrada' USING ERRCODE = '22023';
  END IF;
END;
$$;

-- Tira a coleta do ar sem apagar; o aluno volta a ver a anterior.
CREATE FUNCTION public.withdraw_sisu_partial(p_collection_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.can_load_sisu_partial() THEN
    RAISE EXCEPTION 'Sem permissão para retirar notas parciais' USING ERRCODE = '42501';
  END IF;
  UPDATE public.sisu_partial_collections SET status = 'withdrawn'
   WHERE id = p_collection_id AND status <> 'withdrawn';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Coleta não encontrada ou já retirada' USING ERRCODE = '22023';
  END IF;
END;
$$;

-- Leitura do aluno: a parcial publicada mais recente de cada opção. Some sozinha quando a
-- nota definitiva do ciclo é importada depois da coleta.
CREATE FUNCTION public.get_sisu_partial_cutoffs(p_opportunity_ids uuid[])
RETURNS TABLE (opportunity_id uuid, cutoff_score numeric, collected_at timestamptz, source text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF cardinality(p_opportunity_ids) > 500 THEN
    RAISE EXCEPTION 'Máximo de 500 opções por consulta' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT DISTINCT ON (s.opportunity_id) s.opportunity_id, s.cutoff_score, c.collected_at, c.source
    FROM public.sisu_partial_cutoffs s
    JOIN public.sisu_partial_collections c ON c.id = s.collection_id AND c.status = 'published'
   WHERE s.opportunity_id = ANY (p_opportunity_ids)
     AND NOT EXISTS (
       SELECT 1 FROM public.etl_run_logs l
        WHERE l.program_id = c.program_id AND l.etl_type = 'sisu'
          AND l.status = 'success' AND l.finished_at > c.collected_at)
   ORDER BY s.opportunity_id, c.collected_at DESC, c.published_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION
  public.can_load_sisu_partial(),
  public.start_sisu_partial(uuid, text, timestamptz),
  public.add_sisu_partial_rows(uuid, jsonb),
  public.publish_sisu_partial(uuid),
  public.withdraw_sisu_partial(uuid),
  public.get_sisu_partial_cutoffs(uuid[])
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.can_load_sisu_partial(),
  public.start_sisu_partial(uuid, text, timestamptz),
  public.add_sisu_partial_rows(uuid, jsonb),
  public.publish_sisu_partial(uuid),
  public.withdraw_sisu_partial(uuid)
TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_sisu_partial_cutoffs(uuid[]) TO anon, authenticated, service_role;
