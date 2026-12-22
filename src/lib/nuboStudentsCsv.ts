import Papa from "papaparse";

/** Linha enviada a `import_nubo_students`. Só saem do navegador as colunas usadas. */
export interface NuboStudentRow {
    /** Linha na planilha (o cabeçalho é a 1), para a pessoa achar o que corrigir. */
    line: number;
    Phone: string;
    full_name?: string;
    birth_date?: string;
    education?: string;
    school_type?: string;
}

export interface NuboStudentsCsv {
    rows: NuboStudentRow[];
    /** Linhas com telefone aproveitável, mas algum dado que não foi reconhecido. */
    unreadableLines: number[];
}

type Field = Exclude<keyof NuboStudentRow, "line">;

const fold = (value: string) =>
    value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim();

// Em ordem de preferência: "Phone" é o nome que a importação sempre usou.
const HEADERS: Record<Field, string[]> = {
    Phone: ["phone", "telefone", "celular", "whatsapp", "numero", "telefone celular", "numero de telefone"],
    full_name: ["nome completo", "nome", "full name", "name"],
    birth_date: ["data de nascimento", "nascimento", "birth date", "data nascimento"],
    education: ["escolaridade", "education"],
    school_type: ["tipo de escola", "school type"],
};

// Os valores são o texto exato do MatchOnboardingForm, inclusive "Pós-Gradução".
const EDUCATION: Record<string, string> = {
    "ensino fundamental": "Ensino Fundamental",
    "ensino medio incompleto": "Ensino Médio Incompleto",
    "ensino medio completo": "Ensino Médio Completo",
    "ensino superior incompleto": "Ensino Superior Incompleto",
    "ensino superior completo": "Ensino Superior Completo",
    "pos graducao": "Pós-Gradução",
    "pos graduacao": "Pós-Gradução",
};
const SCHOOL_TYPE: Record<string, string> = {
    "escola publica": "Escola pública",
    "publica": "Escola pública",
    "escola particular com bolsa 100%": "Escola particular com bolsa 100%",
    "escola particular com bolsa parcial": "Escola particular com bolsa parcial",
    "escola particular sem bolsa": "Escola particular sem bolsa",
};

/** Aceita DD/MM/AAAA e AAAA-MM-DD. */
function parseDate(value: string): string | undefined {
    const br = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
    const iso = br ? `${br[3]}-${br[2].padStart(2, "0")}-${br[1].padStart(2, "0")}` : value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
    const date = new Date(`${iso}T00:00:00Z`);
    const valid = !Number.isNaN(date.getTime()) && date.toISOString().startsWith(iso);
    return valid && iso >= "1900-01-01" && date <= new Date() ? iso : undefined;
}

const PARSERS: Record<Exclude<Field, "Phone">, (value: string) => string | undefined> = {
    full_name: (value) => value,
    birth_date: parseDate,
    education: (value) => EDUCATION[fold(value)],
    school_type: (value) => SCHOOL_TYPE[fold(value)],
};

/** Lê o CSV da lista de alunos. Lança erro, com texto para a tela, se não houver o que importar. */
export function parseNuboStudentsCsv(text: string): NuboStudentsCsv {
    // Linhas vazias são filtradas depois, para o número da linha bater com a planilha.
    const table = Papa.parse<string[]>(text.replace(/^\uFEFF/, ""), { header: false }).data;
    const headers = (table[0] ?? []).map(fold);
    const column = (field: Field) => {
        const match = HEADERS[field].find((name) => headers.includes(name));
        return match === undefined ? -1 : headers.indexOf(match);
    };

    const phoneColumn = column("Phone");
    if (phoneColumn < 0) {
        throw new Error('O arquivo não tem uma coluna de telefone. Dê a ela o nome "Telefone" e importe de novo.');
    }
    const extras = (Object.keys(PARSERS) as (keyof typeof PARSERS)[])
        .map((field) => ({ field, index: column(field) }))
        .filter(({ index }) => index >= 0);

    const rows: NuboStudentRow[] = [];
    const unreadableLines: number[] = [];
    table.slice(1).forEach((cells, index) => {
        if (cells.every((cell) => !cell?.trim())) return;
        const row: NuboStudentRow = { line: index + 2, Phone: (cells[phoneColumn] ?? "").trim() };
        let unreadable = false;
        for (const { field, index: cellIndex } of extras) {
            const raw = (cells[cellIndex] ?? "").trim();
            if (!raw) continue;
            const parsed = PARSERS[field](raw);
            if (parsed) row[field] = parsed;
            else unreadable = true;
        }
        rows.push(row);
        if (unreadable) unreadableLines.push(row.line);
    });

    if (rows.length === 0) throw new Error("O arquivo não tem nenhuma linha de aluno.");
    return { rows, unreadableLines };
}

/** "2, 5 e mais 3" — não despeja centenas de números na tela. */
export function summarizeLines(lines: (number | string)[], max = 15): string {
    const shown = lines.slice(0, max).join(", ");
    return lines.length > max ? `${shown} e mais ${lines.length - max}` : shown;
}
