-- NUB-RD-81: marca "Aluno Nubo" nas telas do admin.
--
-- Uma consulta por ids atende todas as telas, sem mudar as RPCs de cada uma.
-- A leitura direta de user_profiles exige a permissão 'Estudantes'; quem só tem
-- 'Parceiros' ou 'Conversas' ficaria sem a marca. Aqui basta ser da equipe, e a
-- função devolve apenas o booleano. Usuário de parceiro não tem user_permissions.
CREATE OR REPLACE FUNCTION public.get_nubo_student_flags(p_user_ids uuid[])
RETURNS TABLE (user_id uuid, is_nubo_student boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.user_permissions up WHERE up.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Acesso restrito à equipe' USING ERRCODE = '42501';
  END IF;
  IF cardinality(p_user_ids) > 1000 THEN
    RAISE EXCEPTION 'Máximo de 1000 ids por consulta' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    SELECT p.id, COALESCE(p.is_nubo_student, false)
      FROM public.user_profiles p
     WHERE p.id = ANY (p_user_ids);
END;
$$;

REVOKE ALL ON FUNCTION public.get_nubo_student_flags(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_nubo_student_flags(uuid[]) TO authenticated;
