import { describe, expect, it } from "vitest";
import { parseNuboStudentsCsv, summarizeLines } from "./nuboStudentsCsv";

describe("parseNuboStudentsCsv", () => {
    it.each(["Phone", "Telefone", "CELULAR", "WhatsApp", "\uFEFFNúmero de telefone"])("reconhece a coluna %s", (header) => {
        expect(parseNuboStudentsCsv(`${header}\n(11) 95408-1455`).rows).toEqual([{ line: 2, Phone: "(11) 95408-1455" }]);
    });

    it("avisa quando não há coluna de telefone ou aluno, em vez de importar zero", () => {
        expect(() => parseNuboStudentsCsv("Nome,Contato\nAna,11954081455")).toThrow(/coluna de telefone/);
        expect(() => parseNuboStudentsCsv("")).toThrow(/coluna de telefone/);
        expect(() => parseNuboStudentsCsv("Telefone\n\n")).toThrow(/nenhuma linha/);
    });

    it("lê CSV do Excel com ponto e vírgula, converte os dados e ignora outras colunas", () => {
        const csv = [
            "Nome completo;Telefone;Data de nascimento;Escolaridade;Tipo de escola;CPF",
            "Ana Lima;11954081455;5/3/2005;ensino medio completo;Escola Pública;000",
            ";;;;;",
            "Bia Reis;11954081456;2004-12-01;Pós-Graduação;;000",
        ].join("\r\n");
        expect(parseNuboStudentsCsv(csv)).toEqual({
            rows: [
                { line: 2, Phone: "11954081455", full_name: "Ana Lima", birth_date: "2005-03-05", education: "Ensino Médio Completo", school_type: "Escola pública" },
                { line: 4, Phone: "11954081456", full_name: "Bia Reis", birth_date: "2004-12-01", education: "Pós-Gradução" },
            ],
            unreadableLines: [],
        });
    });

    it("mantém o telefone e aponta a linha quando um dado não é reconhecido", () => {
        const { rows, unreadableLines } = parseNuboStudentsCsv(
            "Telefone,Nascimento,Escolaridade\n11954081455,31/02/2005,médio\n11954081456,01/02/2999,\n,,Ensino Fundamental");
        expect(rows).toEqual([
            { line: 2, Phone: "11954081455" },
            { line: 3, Phone: "11954081456" },
            { line: 4, Phone: "", education: "Ensino Fundamental" },
        ]);
        expect(unreadableLines).toEqual([2, 3]);
    });

    it("resume listas longas de linhas", () => {
        expect(summarizeLines([2, 5])).toBe("2, 5");
        expect(summarizeLines([1, 2, 3, 4], 2)).toBe("1, 2 e mais 2");
    });
});
