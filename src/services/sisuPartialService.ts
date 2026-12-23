// NUB-RD-102: carga da nota de corte parcial do SiSU a partir de um CSV.
import Papa from "papaparse";
import { supabase } from "@/integrations/supabase/client";

export interface PartialRow {
  course: string;
  shift: string;
  modality: string;
  score: string;
  ies?: string;
  campus?: string;
}

export interface PartialLoadResult {
  collectionId: string;
  received: number;
  saved: number;
  noScore: number;
  unmatched: number;
  examples: PartialRow[];
}

export interface PartialCollection {
  id: string;
  source: string;
  collected_at: string;
  status: "loading" | "published" | "withdrawn";
  rows_received: number;
  rows_no_score: number;
  rows_unmatched: number;
}

const CHUNK = 2000;
const MAX_EXAMPLES = 5;

/** Nomes de coluna dos arquivos do SiSU. */
const COLUMNS: Record<keyof PartialRow, string> = {
  course: "CO_IES_CURSO",
  shift: "DS_TURNO",
  modality: "DS_MOD_CONCORRENCIA",
  score: "NU_NOTACORTE",
  ies: "CO_IES",
  campus: "NO_CAMPUS",
};
export const REQUIRED_COLUMNS = [COLUMNS.course, COLUMNS.shift, COLUMNS.modality, COLUMNS.score];

/** Os arquivos do MEC vêm ora em UTF-8, ora em Windows-1252. */
function decode(buffer: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("windows-1252").decode(buffer);
  }
}

export function parsePartialCsv(buffer: ArrayBuffer): PartialRow[] {
  const { data, meta } = Papa.parse<Record<string, string>>(decode(buffer), {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim().toUpperCase(),
  });
  const missing = REQUIRED_COLUMNS.filter((c) => !meta.fields?.includes(c));
  if (missing.length > 0) throw new Error(`Faltam colunas no arquivo: ${missing.join(", ")}`);
  if (data.length === 0) throw new Error("O arquivo não tem linhas.");
  return data.map((r) => ({
    course: r[COLUMNS.course] ?? "",
    shift: r[COLUMNS.shift] ?? "",
    modality: r[COLUMNS.modality] ?? "",
    score: r[COLUMNS.score] ?? "",
    ies: r[COLUMNS.ies] ?? "",
    campus: r[COLUMNS.campus] ?? "",
  }));
}

// As funções ainda não estão nos tipos gerados do Supabase.
async function rpc<T>(name: string, params: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name as never, params as never);
  if (error) throw new Error(error.message);
  return data as T;
}

/** Envia as linhas sem publicar: o aluno só vê depois de publishPartial. */
export async function loadPartial(
  input: { programId: string; source: string; collectedAt: string; rows: PartialRow[] },
  onProgress?: (percent: number) => void,
): Promise<PartialLoadResult> {
  const collectionId = await rpc<string>("start_sisu_partial", {
    p_program_id: input.programId,
    p_source: input.source,
    p_collected_at: input.collectedAt,
  });
  const total: PartialLoadResult = { collectionId, received: 0, saved: 0, noScore: 0, unmatched: 0, examples: [] };
  for (let i = 0; i < input.rows.length; i += CHUNK) {
    const r = await rpc<{ received: number; saved: number; no_score: number; unmatched: number; examples: PartialRow[] }>(
      "add_sisu_partial_rows",
      { p_collection_id: collectionId, p_rows: input.rows.slice(i, i + CHUNK) },
    );
    total.received += r.received;
    total.saved += r.saved;
    total.noScore += r.no_score;
    total.unmatched += r.unmatched;
    total.examples = [...total.examples, ...r.examples].slice(0, MAX_EXAMPLES);
    onProgress?.(Math.round((total.received / input.rows.length) * 100));
  }
  return total;
}

export const publishPartial = (collectionId: string) =>
  rpc<null>("publish_sisu_partial", { p_collection_id: collectionId });

export const withdrawPartial = (collectionId: string) =>
  rpc<null>("withdraw_sisu_partial", { p_collection_id: collectionId });

export async function fetchPartialCollections(programId: string): Promise<PartialCollection[]> {
  const { data, error } = await supabase
    .from("sisu_partial_collections" as never)
    .select("id, source, collected_at, status, rows_received, rows_no_score, rows_unmatched")
    .eq("program_id", programId)
    .neq("status", "loading")
    .order("collected_at", { ascending: false })
    .limit(20);
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as PartialCollection[];
}
