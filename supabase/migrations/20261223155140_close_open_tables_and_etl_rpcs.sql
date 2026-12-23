-- NUB-SUP-99: fecha as tabelas sem RLS e as RPCs de importação do MEC.
--
-- Antes: 11 tabelas sem RLS e com GRANT ALL para anon (leitura anônima confirmada
-- em produção em 2026-12-23), e RPCs etl_* sem guard: qualquer estudante logado
-- podia importar, parar ou desfazer uma importação.
--
-- nubo_student_whitelist é tratada à parte (NUB-SUP-97).
-- Idempotente.

-- 1. Dados públicos do catálogo: continuam legíveis, ninguém grava pela API.
-- 2. Dados internos: só funções SECURITY DEFINER e service_role.
DO $$
DECLARE
  v_public   text[] := ARRAY['channel_mediums', 'concurrency_tag_rules', 'course_groups',
                             'opportunities_sisu_vacancies', 'platforms', 'states'];
  v_internal text[] := ARRAY['agent_executions', 'etl_run_logs', 'rawemec', 'rawprouni',
                             'rawsisuvacancies'];
  v_table text;
  v_role  text;
BEGIN
  FOREACH v_table IN ARRAY v_public || v_internal LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    -- partner é criado à mão e pode não existir no ambiente.
    FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'partner') LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', v_table, v_role);
      IF v_table = ANY (v_public) THEN
        EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', v_table, v_role);
      END IF;
    END LOOP;
    IF v_table = ANY (v_public) THEN
      EXECUTE format('DROP POLICY IF EXISTS "Leitura pública" ON public.%I', v_table);
      EXECUTE format('CREATE POLICY "Leitura pública" ON public.%I FOR SELECT USING (true)', v_table);
    END IF;
  END LOOP;
END $$;

-- A tela de Importação lê o histórico com a sessão de quem está logado.
GRANT SELECT ON TABLE public.etl_run_logs TO authenticated;
DROP POLICY IF EXISTS "Equipe lê o histórico de importação" ON public.etl_run_logs;
CREATE POLICY "Equipe lê o histórico de importação" ON public.etl_run_logs
  FOR SELECT TO authenticated
  USING (public.is_backoffice_admin() OR public.has_permission('Dashboard'));

-- 3. Guard das RPCs. 'Dashboard' é a permissão que o menu exige para a Importação.
CREATE OR REPLACE FUNCTION public.assert_etl_operator() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text := nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
BEGIN
  IF v_role = 'service_role' THEN
    RETURN;
  END IF;
  -- Sem JWT e fora do PostgREST: cron, migration ou conexão direta ao banco.
  IF v_role IS NULL AND session_user <> 'authenticator' THEN
    RETURN;
  END IF;
  IF public.is_backoffice_admin() OR public.has_permission('Dashboard') THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'Sem permissão para executar a importação' USING ERRCODE = '42501';
END;
$$;

DO $$
DECLARE
  v_role text;
BEGIN
  REVOKE ALL ON FUNCTION public.assert_etl_operator() FROM PUBLIC;
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'partner') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.assert_etl_operator() FROM %I', v_role);
  END LOOP;
END $$;

-- Insere o guard no primeiro BEGIN da definição que está no banco, para não
-- sobrescrever diferenças entre ambientes. CREATE OR REPLACE preserva dono e ACL.
DO $$
DECLARE
  v_fn  record;
  v_def text;
BEGIN
  FOR v_fn IN
    SELECT p.oid, p.oid::regprocedure AS sig, p.prosecdef
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname LIKE 'etl\_%'
       AND p.prokind = 'f'
  LOOP
    v_def := pg_get_functiondef(v_fn.oid);
    IF position('assert_etl_operator' IN v_def) = 0 THEN
      EXECUTE regexp_replace(v_def, '\mBEGIN\M', E'BEGIN\n  PERFORM public.assert_etl_operator();');
    END IF;
    -- etl_import_sisu_vacancies paginada rodava com a permissão de quem chama e
    -- deixaria de gravar nas tabelas fechadas acima.
    IF NOT v_fn.prosecdef THEN
      EXECUTE format('ALTER FUNCTION %s SECURITY DEFINER SET search_path TO ''public''', v_fn.sig);
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname LIKE 'etl\_%'
       AND p.prokind = 'f'
       AND (NOT p.prosecdef OR position('PERFORM public.assert_etl_operator();' IN p.prosrc) = 0)
  ) THEN
    RAISE EXCEPTION 'Há RPC public.etl_* sem guard';
  END IF;
END $$;
