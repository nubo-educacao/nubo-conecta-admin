import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

/** `true`/`false` por id de usuário. Id ausente = não sabemos (sem cadastro, carregando ou erro). */
export type NuboStudentFlags = Record<string, boolean>;

const CHUNK = 1000;
const EMPTY: NuboStudentFlags = {};

export async function getNuboStudentFlags(userIds: string[]): Promise<NuboStudentFlags> {
  const chunks: string[][] = [];
  for (let i = 0; i < userIds.length; i += CHUNK) chunks.push(userIds.slice(i, i + CHUNK));

  const flags: NuboStudentFlags = {};
  const results = await Promise.all(chunks.map((ids) =>
    supabase.rpc("get_nubo_student_flags" as any, { p_user_ids: ids })));
  for (const { data, error } of results) {
    if (error) throw error;
    for (const row of (data as unknown as { user_id: string; is_nubo_student: boolean }[]) ?? []) {
      flags[row.user_id] = row.is_nubo_student;
    }
  }
  return flags;
}

/** Marca "Aluno Nubo" dos usuários de uma tela do admin. Não usar no portal do parceiro. */
export function useNuboStudentFlags(userIds: (string | null | undefined)[]): NuboStudentFlags {
  const ids = useMemo(
    () => [...new Set(userIds.filter((id): id is string => !!id))].sort(),
    [userIds],
  );
  const { data } = useQuery({
    queryKey: ["nuboStudentFlags", ids],
    queryFn: () => getNuboStudentFlags(ids),
    enabled: ids.length > 0,
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });
  return data ?? EMPTY;
}
