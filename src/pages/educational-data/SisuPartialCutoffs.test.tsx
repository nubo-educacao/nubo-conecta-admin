// NUB-RD-102: o arquivo é conferido antes, e só vai para os alunos no segundo clique.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => {
  const query: Record<string, unknown> = {};
  for (const m of ["select", "eq", "neq", "order"]) query[m] = () => query;
  query.limit = async () => ({ data: [], error: null });
  return { supabase: { rpc, from: () => query } };
});
vi.mock("@/hooks/useEtlPipeline", () => ({
  useActivePrograms: () => ({
    data: [
      { id: "s27", type: "sisu", cycle_year: 2027, cycle_semester: "1" },
      { id: "p27", type: "prouni", cycle_year: 2027, cycle_semester: "1" },
    ],
  }),
}));

import { loadPartial, parsePartialCsv } from "@/services/sisuPartialService";
import SisuPartialCutoffs from "./SisuPartialCutoffs";

const HEADER = "CO_IES;NO_CAMPUS;CO_IES_CURSO;DS_TURNO;DS_MOD_CONCORRENCIA;NU_NOTACORTE";
const CSV = `${HEADER}\n587;Recife;14.514;Noturno;Ampla concorrência;700,50\n`;
const utf8 = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0)).buffer as ArrayBuffer;
const calls = () => rpc.mock.calls.map(([name]) => name);

beforeEach(() => {
  rpc.mockReset();
  rpc.mockImplementation(async (name: string, params: { p_rows?: unknown[] }) => {
    if (name === "start_sisu_partial") return { data: "col-1", error: null };
    if (name === "add_sisu_partial_rows") {
      const n = params.p_rows!.length;
      return { data: { received: n, saved: n - 1, no_score: 0, unmatched: 1, examples: [params.p_rows![0]] }, error: null };
    }
    return { data: null, error: null };
  });
});

describe("arquivo", () => {
  it("lê UTF-8 e Windows-1252 com os mesmos textos", () => {
    for (const buffer of [utf8(CSV), latin1(CSV)]) {
      expect(parsePartialCsv(buffer)).toEqual([
        { ies: "587", campus: "Recife", course: "14.514", shift: "Noturno", modality: "Ampla concorrência", score: "700,50" },
      ]);
    }
  });
  it("diz quais colunas faltam", () => {
    expect(() => parsePartialCsv(utf8("CO_IES_CURSO;DS_TURNO\n1;Noturno\n"))).toThrow("DS_MOD_CONCORRENCIA, NU_NOTACORTE");
  });
  it("envia em blocos e soma o resultado", async () => {
    const rows = Array.from({ length: 4500 }, () => parsePartialCsv(utf8(CSV))[0]);
    const r = await loadPartial({ programId: "s27", source: "MEC", collectedAt: "2027-01-20T17:00:00.000Z", rows });
    expect(calls()).toEqual(["start_sisu_partial", ...Array(3).fill("add_sisu_partial_rows")]);
    expect(r).toMatchObject({ received: 4500, saved: 4497, unmatched: 3 });
  });
});

describe("tela", () => {
  const change = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it("confere primeiro, publica depois, e editar um campo descarta a conferência", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SisuPartialCutoffs />
      </QueryClientProvider>,
    );
    expect(screen.queryByText(/ProUni/i)).not.toBeInTheDocument();
    const check = screen.getByRole("button", { name: "Conferir arquivo" });
    expect(check).toBeDisabled();
    change(/Ciclo/, "s27");
    change(/Data e hora/, "2026-01-20T14:00");
    const file = new File([CSV + "587;Recife;1;Noturno;Ampla concorrência;500\n"], "dia.csv");
    file.arrayBuffer = async () => utf8(CSV + "587;Recife;1;Noturno;Ampla concorrência;500\n");
    fireEvent.change(screen.getByLabelText(/Arquivo/), { target: { files: [file] } });
    fireEvent.click(check);
    expect(await screen.findByText(/Nada foi publicado ainda/)).toBeInTheDocument();
    expect(screen.getByText("Não encontradas no catálogo: 1")).toBeInTheDocument();
    expect(calls()).not.toContain("publish_sisu_partial");

    change(/Fonte/, "Outra fonte");
    expect(screen.queryByText(/Nada foi publicado ainda/)).not.toBeInTheDocument();
    fireEvent.click(check);
    fireEvent.click(await screen.findByRole("button", { name: "Publicar para os alunos" }));
    await waitFor(() => expect(rpc).toHaveBeenLastCalledWith("publish_sisu_partial", { p_collection_id: "col-1" }));
    await waitFor(() => expect(screen.queryByText(/Nada foi publicado ainda/)).not.toBeInTheDocument());
  });
});
