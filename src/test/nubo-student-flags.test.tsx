// NUB-RD-81: marca "Aluno Nubo" nas telas do admin, e fora do portal do parceiro.
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/services/applicationsService", () => ({ getPartnerFormFieldsMap: vi.fn(async () => ({})) }));

import ApplicationsTable from "@/components/applications/ApplicationsTable";
import AffiliatesModal from "@/components/influencers/AffiliatesModal";
import { SeanEllisTable } from "@/components/seanellis/SeanEllisTable";
import { getNuboStudentFlags, useNuboStudentFlags } from "@/hooks/useNuboStudentFlags";
import { buildMultiSheetApplicationsExport } from "@/lib/applicationsExport";

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);
const app = (id: string, user_id: string) => ({
  id, user_id, partner_id: "op", partner_name: "Bolsa", full_name: `Pessoa ${user_id}`, phone: null,
  status: "SUBMITTED", answers: {}, eligibility_results: [], created_at: "2026-12-01T12:00:00Z",
}) as any;
const apps = [app("1", "nubo"), app("2", "outro"), app("3", "sem-info")];
const flags = { nubo: true, outro: false };
const row = (name: string) => screen.getByText(name).closest("tr")!;

beforeEach(() => {
  rpc.mockReset().mockImplementation(async (name: string, args: any) => name === "get_nubo_student_flags"
    ? { data: args.p_user_ids.filter((id: string) => id in flags).map((id: string) => ({ user_id: id, is_nubo_student: (flags as any)[id] })), error: null }
    : { data: [{ id: "nubo", full_name: "Afiliada", created_at: "2026-12-01", phone: null }], error: null });
});
afterEach(cleanup);

describe("busca da marca", () => {
  it("divide em blocos de 1000 e junta o resultado", async () => {
    await getNuboStudentFlags(Array.from({ length: 2001 }, (_, i) => `u${i}`));
    expect(rpc.mock.calls.map(([, args]) => args.p_user_ids.length)).toEqual([1000, 1000, 1]);
  });

  it("tira ids repetidos e vazios, e não consulta sem ids", async () => {
    const ids = ["outro", null, "nubo", "nubo", undefined];
    const { result } = renderHook(() => useNuboStudentFlags(ids), { wrapper });
    await waitFor(() => expect(result.current).toEqual(flags));
    expect(rpc).toHaveBeenCalledWith("get_nubo_student_flags", { p_user_ids: ["nubo", "outro"] });
    rpc.mockClear();
    renderHook(() => useNuboStudentFlags([null]), { wrapper });
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("inscrições", () => {
  const props = { applications: apps, isLoading: false, onViewAnswers: vi.fn() };

  it("no admin mostra Sim, Não e — quando não há informação", () => {
    render(<ApplicationsTable {...props} nuboFlags={flags} />, { wrapper });
    expect(screen.getByRole("columnheader", { name: "Aluno Nubo" })).toBeInTheDocument();
    expect(row("Pessoa nubo").cells[2]).toHaveTextContent("Sim");
    expect(row("Pessoa outro").cells[2]).toHaveTextContent("Não");
    expect(row("Pessoa sem-info").cells[2]).toHaveTextContent("—");
  });

  it("no portal do parceiro não mostra a coluna nem consulta a marca", () => {
    render(<ApplicationsTable {...props} />, { wrapper });
    expect(screen.queryByText("Aluno Nubo")).not.toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("a exportação só leva a coluna quando o admin envia a marca", () => {
    const [admin] = buildMultiSheetApplicationsExport(apps, {}, { showPartnerColumn: true, nuboFlags: flags });
    const column = admin.headers.indexOf("Aluno Nubo");
    expect(admin.rows.map((r) => r[column])).toEqual(["Sim", "Não", "—"]);
    for (const r of admin.rows) expect(r).toHaveLength(admin.headers.length);
    const [portal] = buildMultiSheetApplicationsExport(apps, {}, { showPartnerColumn: false });
    expect(portal.headers).not.toContain("Aluno Nubo");
  });
});

describe("outras telas", () => {
  it("afiliados do influenciador", async () => {
    render(<AffiliatesModal open onOpenChange={vi.fn()} influencerCode="x" influencerName="X" />, { wrapper });
    await waitFor(() => expect(row("Afiliada").cells[2]).toHaveTextContent("Sim"));
  });

  it("Sean Ellis: resposta sem usuário identificado fica com —", async () => {
    render(<SeanEllisTable data={[{ id: "a", full_name: "Com", user_id: "outro" }, { id: "b", full_name: "Sem", user_id: null }] as any} />, { wrapper });
    await waitFor(() => expect(row("Com").cells[3]).toHaveTextContent("Não"));
    expect(row("Sem").cells[3]).toHaveTextContent("—");
  });
});
