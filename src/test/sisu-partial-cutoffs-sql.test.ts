// @vitest-environment node
// NUB-RD-102: carga, publicação e leitura da nota de corte parcial do SiSU.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

const migration = readFileSync(new URL("../../supabase/migrations/20261223165736_sisu_partial_cutoffs.sql", import.meta.url), "utf8");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TEAM, STUDENT] = [id(1), id(2)];
const [SISU, PROUNI] = [id(10), id(11)];
const [AC, COTA, OTHER_CAMPUS, OLD_CYCLE] = [id(41), id(42), id(43), id(44)];
const COTA_TEXT = "Candidatos com renda (Lei nº 12.711/2012).";
let db: PGlite;

async function as<T = Record<string, unknown>>(role: string, uid: string, sql: string, params: unknown[] = []) {
  await db.exec(`SET test.uid='${uid}'; SET ROLE ${role};`);
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec("RESET ROLE; RESET test.uid;");
  }
}
const team = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => as<T>("authenticated", TEAM, sql, params);
const start = async (at = "2026-01-20T17:00:00Z", program = SISU) =>
  (await team<{ id: string }>("SELECT public.start_sisu_partial($1, ' MEC ', $2) AS id", [program, at]))[0].id;
const add = async (collection: string, rows: unknown) =>
  (await team<{ r: Record<string, unknown> }>("SELECT public.add_sisu_partial_rows($1, $2::jsonb) AS r", [collection, JSON.stringify(rows)]))[0].r;
const publish = (collection: string) => team("SELECT public.publish_sisu_partial($1)", [collection]);
const read = async () =>
  (await as<{ opportunity_id: string; cutoff_score: string; source: string }>("anon", "",
    `SELECT opportunity_id, cutoff_score, source FROM public.get_sisu_partial_cutoffs(ARRAY['${AC}','${COTA}','${OTHER_CAMPUS}','${OLD_CYCLE}']::uuid[]) ORDER BY 1`))
    .map((r) => [r.opportunity_id, Number(r.cutoff_score)]);
const row = (over: Record<string, unknown> = {}) => ({ course: "14.514", shift: "Noturno", modality: "Ampla concorrência", score: "700,50", ...over });

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    CREATE TABLE user_permissions (user_id uuid, permission text);
    CREATE FUNCTION is_backoffice_admin() RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT false $$;
    CREATE FUNCTION has_permission(p text) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$
      SELECT EXISTS (SELECT 1 FROM public.user_permissions WHERE user_id = auth.uid() AND permission = p) $$;
    CREATE TABLE programs (id uuid PRIMARY KEY, type text, cycle_year int, cycle_semester text);
    CREATE TABLE institutions (id uuid PRIMARY KEY, external_code text);
    CREATE TABLE campus (id uuid PRIMARY KEY, institution_id uuid, name text);
    CREATE TABLE courses (id uuid PRIMARY KEY, campus_id uuid, course_code text);
    CREATE TABLE opportunities (id uuid PRIMARY KEY, course_id uuid, opportunity_type text, year int, semester text, shift text, concurrency_type text, cutoff_score numeric);
    CREATE TABLE etl_run_logs (program_id uuid, etl_type text, status text, finished_at timestamptz);
    INSERT INTO user_permissions VALUES ('${TEAM}', 'Dashboard');
    INSERT INTO programs VALUES ('${SISU}', 'sisu', 2027, '1'), ('${PROUNI}', 'prouni', 2027, '1');
    INSERT INTO institutions VALUES ('${id(20)}', '587');
    INSERT INTO campus VALUES ('${id(21)}', '${id(20)}', 'Recife'), ('${id(22)}', '${id(20)}', 'Garanhuns');
    INSERT INTO courses VALUES ('${id(31)}', '${id(21)}', '14514'), ('${id(32)}', '${id(22)}', '14514'), ('${id(33)}', '${id(21)}', '900');
    INSERT INTO opportunities VALUES
      ('${AC}', '${id(31)}', 'sisu', 2027, '1', 'Noturno', 'Ampla concorrência', 650),
      ('${COTA}', '${id(31)}', 'sisu', 2027, '1', 'Noturno', '${COTA_TEXT}', 600),
      ('${OTHER_CAMPUS}', '${id(32)}', 'sisu', 2027, '1', 'Noturno', 'Ampla concorrência', 640),
      ('${OLD_CYCLE}', '${id(33)}', 'sisu', 2026, '1', 'Noturno', 'Ampla concorrência', 640);
  `);
  await db.exec(migration);
}, 60_000);
beforeEach(() => db.exec("DELETE FROM sisu_partial_collections; DELETE FROM etl_run_logs;"));
afterAll(() => db?.close());

it("só aparece para o aluno depois de publicada, e não mexe na nota do ciclo", async () => {
  const c = await start();
  const r = await add(c, [row({ ies: "587", campus: "recife" }), row({ modality: `  ${COTA_TEXT.toUpperCase()} `, score: 612.3 })]);
  expect(r).toMatchObject({ received: 2, saved: 2, unmatched: 0, no_score: 0 });
  expect(await read()).toEqual([]);
  await publish(c);
  expect(await read()).toEqual([[AC, 700.5], [COTA, 612.3]]);
  expect((await db.query("SELECT cutoff_score FROM opportunities WHERE id = $1", [AC])).rows).toEqual([{ cutoff_score: "650" }]);
});

it("não adivinha: campus ambíguo, outro ciclo e nota inválida voltam como não encontrados", async () => {
  const c = await start();
  const r = await add(c, [row(), row({ course: "900" }), row({ campus: "Recife", score: "70050" }), row({ campus: "Recife", score: "abc" }), row({ score: "" }), row({ score: "0,00" })]);
  expect(r).toMatchObject({ received: 6, saved: 0, unmatched: 4, no_score: 2 });
  expect(r.examples).toHaveLength(4);
  await expect(publish(c)).rejects.toThrow(/nenhuma nota/);
});

it("vale a coleta mais recente; opção que faltou nela mantém a anterior", async () => {
  const [a, b] = [await start("2026-01-20T17:00:00Z"), await start("2026-01-21T17:00:00Z")];
  await add(a, [row({ campus: "Recife" }), row({ modality: COTA_TEXT, score: 612 })]);
  await add(b, [row({ campus: "Recife", score: "710" })]);
  await publish(b);
  await publish(a);
  expect(await read()).toEqual([[AC, 710], [COTA, 612]]);
  await team("SELECT public.withdraw_sisu_partial($1)", [b]);
  expect(await read()).toEqual([[AC, 700.5], [COTA, 612]]);
});

it("some quando a nota definitiva é importada depois da coleta", async () => {
  const c = await start();
  await add(c, [row({ campus: "Recife" })]);
  await publish(c);
  await db.query("INSERT INTO etl_run_logs VALUES ($1, 'sisu', 'success', '2026-01-19')", [SISU]);
  expect(await read()).toHaveLength(1);
  await db.query("INSERT INTO etl_run_logs VALUES ($1, 'sisu', 'success', '2026-01-30')", [SISU]);
  expect(await read()).toEqual([]);
});

it("coleta publicada não recebe mais linhas; futuro e ProUni são recusados", async () => {
  const c = await start();
  await add(c, [row({ campus: "Recife" })]);
  await publish(c);
  await expect(add(c, [row()])).rejects.toThrow(/já encerrada/);
  await expect(publish(c)).rejects.toThrow(/já encerrada/);
  await expect(start("2999-01-01T00:00:00Z")).rejects.toThrow(/futuro/);
  await expect(start("2026-01-20T17:00:00Z", PROUNI)).rejects.toThrow(/SiSU não encontrado/);
});

it("aluno e anônimo não carregam, não publicam e não leem as tabelas", async () => {
  const c = await start();
  for (const sql of [`start_sisu_partial('${SISU}', 'MEC', now())`, `add_sisu_partial_rows('${c}', '[]')`, `publish_sisu_partial('${c}')`, `withdraw_sisu_partial('${c}')`]) {
    await expect(as("authenticated", STUDENT, `SELECT public.${sql}`)).rejects.toThrow(/Sem permissão/);
    await expect(as("anon", "", `SELECT public.${sql}`)).rejects.toThrow(/permission denied/);
  }
  expect(await as("authenticated", STUDENT, "SELECT * FROM sisu_partial_collections")).toEqual([]);
  expect(await team("SELECT id FROM sisu_partial_collections")).toHaveLength(1);
  await expect(team("SELECT * FROM sisu_partial_cutoffs")).rejects.toThrow(/permission denied/);
  await expect(as("anon", "", "SELECT * FROM sisu_partial_collections")).rejects.toThrow(/permission denied/);
  await expect(team("INSERT INTO sisu_partial_collections (program_id, source, collected_at) VALUES (gen_random_uuid(), 'x', now())")).rejects.toThrow(/permission denied/);
});
