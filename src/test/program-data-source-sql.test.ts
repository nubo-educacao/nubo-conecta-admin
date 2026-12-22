// @vitest-environment node
// NUB-SUP-98: de qual ciclo vieram as notas de corte e as vagas.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";

const migration = readFileSync(
  new URL("../../supabase/migrations/20261222193316_program_data_source_cycle.sql", import.meta.url), "utf8");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SRC = id(1), TARGET = id(2), COMPARED = id(3), IMPORTED = id(4), PARTIAL = id(5);
let db: PGlite;

const source = async (program: string) => {
  const { rows } = await db.query<{ c: string | null; v: string | null }>(
    "SELECT cutoff_source_program_id c, vacancies_source_program_id v FROM programs WHERE id=$1", [program]);
  return [rows[0].c, rows[0].v];
};
const run = (program: string, type: string, status = "success") => db.exec(`
  INSERT INTO etl_run_logs (program_id, etl_type, status) VALUES ('${program}', '${type}', 'running');
  UPDATE etl_run_logs SET status='${status}', finished_at=now()
   WHERE program_id='${program}' AND etl_type='${type}' AND status='running';`);
// Mesma ordem das RPCs: o log vira success antes de prev_program_id ser gravado.
const clone = (type: string) => db.exec(`
  BEGIN;
  INSERT INTO etl_run_logs (program_id, etl_type, status) VALUES ('${TARGET}', '${type}', 'running');
  UPDATE etl_run_logs SET status='success', finished_at=now() WHERE status='running';
  UPDATE programs SET prev_program_id='${SRC}' WHERE id='${TARGET}';
  COMMIT;`);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE TABLE programs (id uuid PRIMARY KEY, prev_program_id uuid);
    CREATE TABLE etl_run_logs (id uuid DEFAULT gen_random_uuid(), program_id uuid, etl_type text, status text, finished_at timestamptz);
    INSERT INTO programs VALUES ('${SRC}', NULL), ('${TARGET}', '${SRC}'), ('${COMPARED}', '${SRC}'), ('${IMPORTED}', '${SRC}'), ('${PARTIAL}', '${SRC}');
    INSERT INTO etl_run_logs (program_id, etl_type, status, finished_at) VALUES
      ('${TARGET}', 'sisu_clone', 'success', '2026-10-29 10:00'),
      ('${TARGET}', 'sisu', 'error', '2026-10-29 11:00'),
      ('${COMPARED}', 'sisu', 'success', '2026-10-29 10:00'),
      ('${IMPORTED}', 'sisu_clone', 'success', '2026-10-29 10:00'),
      ('${IMPORTED}', 'sisu_vacancies', 'success', '2026-10-30 10:00'),
      ('${IMPORTED}', 'sisu', 'success', '2026-10-30 11:00'),
      ('${PARTIAL}', 'prouni_clone', 'success', '2026-10-29 10:00'),
      ('${PARTIAL}', 'prouni_vacancies', 'success', '2026-10-30 10:00');
  `);
  await db.exec(migration);
  await db.exec(migration); // reaplicar não muda nada
}, 60_000);
afterAll(() => db?.close());

it("preenche os ciclos já clonados e ignora quem só tem comparação", async () => {
  expect(await source(TARGET)).toEqual([SRC, SRC]);
  expect(await source(COMPARED)).toEqual([null, null]);
  expect(await source(IMPORTED)).toEqual([null, null]);
  expect(await source(PARTIAL)).toEqual([SRC, null]);
});

for (const [name, cutoff, vacancies] of [["sisu", "sisu", "sisu_vacancies"], ["prouni", "prouni_base", "prouni_vacancies"]]) {
  it(`${name}: clonagem marca, importação real limpa cada parte, rollback limpa tudo`, async () => {
    await db.exec(`UPDATE programs SET prev_program_id=NULL, cutoff_source_program_id=NULL, vacancies_source_program_id=NULL WHERE id='${TARGET}'`);
    await clone(`${name}_clone`);
    expect(await source(TARGET)).toEqual([SRC, SRC]);
    await run(TARGET, cutoff, "error");
    expect(await source(TARGET)).toEqual([SRC, SRC]);
    await run(TARGET, vacancies);
    expect(await source(TARGET)).toEqual([SRC, null]);
    await run(TARGET, cutoff);
    expect(await source(TARGET)).toEqual([null, null]);
    await clone(`${name}_clone`);
    await run(TARGET, `rollback_${name}_clone`);
    expect(await source(TARGET)).toEqual([null, null]);
  });
}

it("sincronização e e-MEC não mexem na origem", async () => {
  await clone("sisu_clone");
  await run(TARGET, "refresh_opportunities");
  await run(TARGET, "emec");
  expect(await source(TARGET)).toEqual([SRC, SRC]);
});
