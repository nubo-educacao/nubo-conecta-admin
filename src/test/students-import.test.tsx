import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Students from "@/pages/Students";

const { importNuboStudents, toast } = vi.hoisted(() => ({
    importNuboStudents: vi.fn(),
    toast: { loading: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/services/studentsService", () => ({
    importNuboStudents,
    getStudents: vi.fn().mockResolvedValue({ data: [], count: 0 }),
    getStudentStats: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/hooks/useStudentFilters", () => ({
    useStudentFilters: () => ({ filters: {}, setFilters: vi.fn(), clearFilters: vi.fn() }),
}));
vi.mock("@/components/students/StudentTable", () => ({ StudentTable: () => null }));
vi.mock("@/components/students/StudentDetailsModal", () => ({ StudentDetailsModal: () => null }));
vi.mock("@/components/students/StudentActivityModal", () => ({ StudentActivityModal: () => null }));
vi.mock("@/components/students/StudentFilterModal", () => ({ StudentFilterModal: () => null }));
vi.mock("@/components/students/StudentStats", () => ({ StudentStats: () => null }));
vi.mock("@/components/students/StudentExportButton", () => ({ StudentExportButton: () => null }));

const ok = {
    imported_whitelist_entries: 1, already_listed: 0, rejected_lines: [] as string[],
    entries_with_data: 0, ambiguous_phones: 0, updated_existing_profiles: 0,
};
async function upload(csv: string) {
    const { container } = render(
        <QueryClientProvider client={new QueryClient()}><Students /></QueryClientProvider>);
    const input = await waitFor(() => {
        const el = container.querySelector<HTMLInputElement>('input[type="file"]');
        if (!el) throw new Error("sem input");
        return el;
    });
    const file = new File([csv], "alunos.csv", { type: "text/csv" });
    file.text = async () => csv; // jsdom não implementa File.text
    fireEvent.change(input, { target: { files: [file] } });
}

describe("importação de alunos Nubo", () => {
    beforeEach(() => vi.clearAllMocks());

    it("envia só as colunas usadas e mostra o resumo", async () => {
        importNuboStudents.mockResolvedValue(ok);
        await upload("Telefone,CPF\n11954081455,000");
        await waitFor(() => expect(toast.success).toHaveBeenCalled());
        expect(importNuboStudents).toHaveBeenCalledWith([{ line: 2, Phone: "11954081455" }]);
    });

    it("mostra as linhas recusadas e mantém o aviso na tela", async () => {
        importNuboStudents.mockResolvedValue({ ...ok, rejected_lines: ["3"] });
        await upload("Telefone\n11954081455\n123");
        await waitFor(() => expect(toast.warning).toHaveBeenCalled());
        const options = toast.warning.mock.calls[0][1];
        expect(options.description).toMatch(/Linhas: 3\./);
        expect(options.duration).toBe(Infinity);
    });

    it("sem coluna de telefone, avisa e não chama o banco", async () => {
        await upload("Contato\n11954081455");
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/coluna de telefone/), expect.anything()));
        expect(importNuboStudents).not.toHaveBeenCalled();
    });

    it("não expõe a mensagem técnica do banco", async () => {
        importNuboStudents.mockRejectedValue(Object.assign(new Error("permission denied for table x"), { code: "42501" }));
        await upload("Telefone\n11954081455");
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Tente novamente/), expect.anything()));
    });
});
