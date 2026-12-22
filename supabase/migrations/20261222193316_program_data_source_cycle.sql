-- NUB-SUP-98: guarda de qual ciclo vieram as notas de corte e as vagas.
--
-- prev_program_id não serve para isso: a clonagem preenche, mas a tela de Importação
-- também, só para comparação, e ele continua preenchido depois da importação real.
--
-- NULL = dado do próprio ciclo (ou ciclo sem dados). As duas origens são separadas
-- porque o MEC publica as vagas antes das notas.

ALTER TABLE public.programs
  ADD COLUMN IF NOT EXISTS cutoff_source_program_id uuid
    REFERENCES public.programs (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS vacancies_source_program_id uuid
    REFERENCES public.programs (id) ON DELETE SET NULL;

COMMENT ON COLUMN public.programs.cutoff_source_program_id IS
  'Ciclo de onde as notas de corte foram clonadas. NULL quando são do próprio ciclo.';
COMMENT ON COLUMN public.programs.vacancies_source_program_id IS
  'Ciclo de onde as vagas foram clonadas. NULL quando são do próprio ciclo.';

-- Fica no log do ETL, por onde passam todas as importações, para não reescrever cada RPC.
CREATE OR REPLACE FUNCTION public.set_program_data_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.programs p
     SET cutoff_source_program_id = CASE
           WHEN NEW.etl_type IN ('sisu_clone', 'prouni_clone') THEN p.prev_program_id
           WHEN NEW.etl_type IN ('sisu', 'prouni_base',
                                 'rollback_sisu_clone', 'rollback_prouni_clone') THEN NULL
           ELSE p.cutoff_source_program_id END,
         vacancies_source_program_id = CASE
           WHEN NEW.etl_type IN ('sisu_clone', 'prouni_clone') THEN p.prev_program_id
           WHEN NEW.etl_type IN ('sisu_vacancies', 'prouni_vacancies',
                                 'rollback_sisu_clone', 'rollback_prouni_clone') THEN NULL
           ELSE p.vacancies_source_program_id END
   WHERE p.id = NEW.program_id;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.set_program_data_source() FROM PUBLIC, anon, authenticated;

-- Adiado para o fim da transação: a clonagem marca o log como 'success' antes de
-- gravar prev_program_id.
DROP TRIGGER IF EXISTS set_program_data_source ON public.etl_run_logs;
CREATE CONSTRAINT TRIGGER set_program_data_source
  AFTER INSERT OR UPDATE ON public.etl_run_logs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status = 'success' AND NEW.program_id IS NOT NULL
        AND NEW.etl_type IN ('sisu_clone', 'prouni_clone', 'sisu', 'prouni_base',
                             'sisu_vacancies', 'prouni_vacancies',
                             'rollback_sisu_clone', 'rollback_prouni_clone'))
  EXECUTE FUNCTION public.set_program_data_source();

-- Ciclos já clonados: vale a clonagem, se nada mais novo a substituiu.
WITH clones AS (
  SELECT DISTINCT ON (program_id) program_id, finished_at
    FROM public.etl_run_logs
   WHERE etl_type IN ('sisu_clone', 'prouni_clone') AND status = 'success'
     AND program_id IS NOT NULL
   ORDER BY program_id, finished_at DESC NULLS LAST
), current_source AS (
  SELECT c.program_id,
         NOT EXISTS (
           SELECT 1 FROM public.etl_run_logs l
            WHERE l.program_id = c.program_id AND l.status = 'success'
              AND l.finished_at > c.finished_at
              AND l.etl_type IN ('sisu', 'prouni_base', 'rollback_sisu_clone', 'rollback_prouni_clone')
         ) AS cutoff_cloned,
         NOT EXISTS (
           SELECT 1 FROM public.etl_run_logs l
            WHERE l.program_id = c.program_id AND l.status = 'success'
              AND l.finished_at > c.finished_at
              AND l.etl_type IN ('sisu_vacancies', 'prouni_vacancies', 'rollback_sisu_clone', 'rollback_prouni_clone')
         ) AS vacancies_cloned
    FROM clones c
)
UPDATE public.programs p
   SET cutoff_source_program_id = CASE WHEN s.cutoff_cloned THEN p.prev_program_id END,
       vacancies_source_program_id = CASE WHEN s.vacancies_cloned THEN p.prev_program_id END
  FROM current_source s
 WHERE p.id = s.program_id;
