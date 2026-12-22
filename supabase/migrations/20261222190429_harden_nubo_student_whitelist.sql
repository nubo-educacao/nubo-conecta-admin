-- NUB-SUP-97: protege a whitelist de alunos Nubo e valida a importação.
--
-- Antes: tabela sem RLS e com GRANT ALL para anon; RPC de importação sem guard;
-- telefone comparado pelo final (LIKE '%' || numero), então um valor vazio casava
-- com todo mundo; e o próprio estudante podia ligar is_nubo_student.
--
-- Não apaga linhas antigas nem desmarca perfis. Linhas fora do padrão ficam
-- inertes, porque a comparação passa a ser por igualdade.

-- Celular brasileiro no formato DDD + 9 dígitos, ou NULL se não der para ter certeza.
-- 10 dígitos começando em 6, 7 ou 8 é número antigo sem o nono dígito. Começando em
-- 9 pode ser um celular atual com um dígito faltando: recusa em vez de adivinhar.
CREATE OR REPLACE FUNCTION public.normalize_br_phone(
  p_phone text,
  p_require_country boolean DEFAULT false
) RETURNS text
LANGUAGE plpgsql IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v text;
BEGIN
  -- Letras cobrem "não tem" e a notação científica do Excel (1,19E+10).
  IF p_phone IS NULL
     OR p_phone ~ '[[:alpha:]]'
     OR (p_phone ~ '^\s*\+' AND p_phone !~ '^\s*\+\s*55') THEN
    RETURN NULL;
  END IF;

  v := ltrim(regexp_replace(p_phone, '\D', '', 'g'), '0');

  IF v ~ '^55\d{10,11}$' THEN
    v := substr(v, 3);
  ELSIF p_require_country THEN
    RETURN NULL;
  END IF;

  IF v ~ '^[1-9]{2}[6-8]\d{7}$' THEN
    v := substr(v, 1, 2) || '9' || substr(v, 3);
  END IF;

  RETURN CASE WHEN v ~ '^[1-9]{2}9\d{8}$' THEN v END;
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_br_phone(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_br_phone(text, boolean) TO service_role;

-- Tabela: só as funções SECURITY DEFINER e o service_role acessam.
ALTER TABLE public.nubo_student_whitelist ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.nubo_student_whitelist FROM PUBLIC, anon, authenticated;

INSERT INTO public.nubo_student_whitelist (phone_number)
SELECT DISTINCT n.phone
  FROM (SELECT public.normalize_br_phone(phone_number) AS phone
          FROM public.nubo_student_whitelist) n
 WHERE n.phone IS NOT NULL
ON CONFLICT (phone_number) DO NOTHING;

ALTER TABLE public.nubo_student_whitelist
  DROP CONSTRAINT IF EXISTS nubo_student_whitelist_phone_format;
ALTER TABLE public.nubo_student_whitelist
  ADD CONSTRAINT nubo_student_whitelist_phone_format
  CHECK (phone_number ~ '^[1-9]{2}9\d{8}$') NOT VALID;

-- Marca o aluno na criação do perfil.
CREATE OR REPLACE FUNCTION public.check_nubo_student_eligibility() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM auth.users u
      JOIN public.nubo_student_whitelist w
        ON w.phone_number = public.normalize_br_phone(u.phone, true)
     WHERE u.id = NEW.id
  ) THEN
    NEW.is_nubo_student := true;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.check_nubo_student_eligibility() FROM PUBLIC, anon, authenticated;

-- O estudante não altera a própria marca. SECURITY INVOKER de propósito: em RPC
-- SECURITY DEFINER (importação) current_user é o dono, e a escrita passa.
-- Preserva o valor em vez de dar erro para não quebrar um upsert do perfil inteiro.
CREATE OR REPLACE FUNCTION public.guard_is_nubo_student() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated', 'partner') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.is_nubo_student := false;
    ELSE
      NEW.is_nubo_student := OLD.is_nubo_student;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_is_nubo_student() FROM PUBLIC, anon, authenticated;

-- Triggers rodam em ordem alfabética: "before_guard" vem antes de "before_insert",
-- que ainda pode ligar a marca de quem está na lista.
DROP TRIGGER IF EXISTS before_guard_is_nubo_student ON public.user_profiles;
CREATE TRIGGER before_guard_is_nubo_student
  BEFORE INSERT OR UPDATE ON public.user_profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_is_nubo_student();

CREATE OR REPLACE FUNCTION public.import_nubo_students(students jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inserted integer;
  v_valid integer;
  v_rejected jsonb;
  v_updated integer;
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
    'updated_existing_profiles', v_updated
  );
END;
$$;

REVOKE ALL ON FUNCTION public.import_nubo_students(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_nubo_students(jsonb) TO authenticated, service_role;

-- O role partner foi criado à mão e pode não existir no ambiente.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'partner') THEN
    REVOKE ALL ON TABLE public.nubo_student_whitelist FROM partner;
    REVOKE ALL ON FUNCTION public.normalize_br_phone(text, boolean) FROM partner;
    REVOKE ALL ON FUNCTION public.check_nubo_student_eligibility() FROM partner;
    REVOKE ALL ON FUNCTION public.guard_is_nubo_student() FROM partner;
    REVOKE ALL ON FUNCTION public.import_nubo_students(jsonb) FROM partner;
  END IF;
END $$;
