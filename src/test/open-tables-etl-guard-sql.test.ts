// @vitest-environment node
// NUB-SUP-99: tabelas sem RLS e RPCs de importação sem guard.
// Usa as definições reais do production_baseline.sql para provar o antes e o depois.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const read = (path: string) =>
  readFileSync(new URL(`../../supabase/${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const baseline = read("production_baseline.sql");
const migration = read("migrations/20261223155140_close_open_tables_and_etl_rpcs.sql");
const etlFunctions = [...baseline.matchAll(
  /CREATE OR REPLACE FUNCTION "public"\."etl_\w+"\([\s\S]*?AS (\$\w*\$)[\s\S]*?\1;/g,
)].map((match) => match[0]);

const PUBLIC_TABLES = ["channel_mediums", "concurrency_tag_rules", "course_groups",
  "opportunities_sisu_vacancies", "platforms", "states"];
const INTERNAL_TABLES = ["agent_executions", "rawemec", "rawprouni", "rawsisuvacancies"];
const ALL_TABLES = [...PUBLIC_TABLES, ...INTERNAL_TABLES, "etl_run_logs"];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ADMIN, OPERATOR, STUDENT, LOG] = [id(1), id(2), id(3), id(9)];
let db: PGlite;

async function as(role: string, uid: string, sql: string) {
  const claims = JSON.stringify({ role, sub: uid || undefined });
  await db.exec(`SET request.jwt.claims='${claims}'; SET ROLE ${role};`);
  try {
    return (await db.query<Record<string, any>>(sql)).rows;
  } finally {
    await db.exec("RESET ROLE; RESET request.jwt.claims;");
  }
}
const stop = (role: string, uid: string) => as(role, uid, `SELECT public.etl_stop_log('${LOG}') AS r`);
const reset = () => db.exec(`UPDATE etl_run_logs SET status='running', finished_at=NULL WHERE id='${LOG}'`);
const status = async () =>
  (await db.query<{ status: string }>(`SELECT status FROM etl_run_logs WHERE id='${LOG}'`)).rows[0].status;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    SET check_function_bodies = off;
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE partner;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
    CREATE TABLE user_permissions (user_id uuid, permission text);
    INSERT INTO user_permissions VALUES ('${ADMIN}', 'Controle de usuários'), ('${OPERATOR}', 'Dashboard');
    ${ALL_TABLES.filter((t) => t !== "etl_run_logs").map((t) => `CREATE TABLE ${t} (id int); INSERT INTO ${t} VALUES (1);`).join("\n")}
    CREATE TABLE etl_run_logs (
      id uuid PRIMARY KEY, program_id uuid, etl_type text, status text, started_at timestamptz DEFAULT now(),
      finished_at timestamptz, records_processed int, errors text, backend_pid int);
    INSERT INTO etl_run_logs (id, etl_type, status) VALUES ('${LOG}', 'sisu', 'running');
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role, partner;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role, partner;
  `);
  for (const name of ["is_backoffice_admin", "has_permission"]) {
    const start = baseline.indexOf(`CREATE OR REPLACE FUNCTION "public"."${name}"(`);
    await db.exec(baseline.slice(start, baseline.indexOf("\n$$;", start) + 4));
  }
  for (const fn of etlFunctions) await db.exec(fn);
}, 60_000);
afterAll(() => db?.close());

describe("tabelas abertas e RPCs de importação", () => {
  it("reproduz o defeito: anônimo grava no catálogo e estudante para uma importação", async () => {
    await as("anon", "", "UPDATE opportunities_sisu_vacancies SET id = 1");
    await stop("authenticated", STUDENT);
    expect(await status()).not.toBe("running");
    await reset();
  });

  it("aplica a migration, e aplicar de novo não duplica o guard", async () => {
    await db.exec(migration);
    await db.exec(migration);
    const { rows } = await db.query<{ name: string; guards: number; definer: boolean }>(`
      SELECT proname AS name, prosecdef AS definer,
             (length(prosrc) - length(replace(prosrc, 'assert_etl_operator', ''))) / length('assert_etl_operator') AS guards
        FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'etl\\_%'`);
    expect(rows.length).toBe(etlFunctions.length);
    expect(rows.length).toBeGreaterThan(9);
    for (const row of rows) expect(row, row.name).toMatchObject({ guards: 1, definer: true });
  });

  it.each(PUBLIC_TABLES)("%s: todos leem, ninguém grava", async (table) => {
    for (const role of ["anon", "authenticated", "partner"]) {
      expect(await as(role, STUDENT, `SELECT * FROM ${table}`)).toHaveLength(1);
      for (const sql of [`INSERT INTO ${table} VALUES (2)`, `UPDATE ${table} SET id = 2`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
        await expect(as(role, STUDENT, sql)).rejects.toThrow(/permission denied/);
      }
    }
  });

  it.each(INTERNAL_TABLES)("%s: só o service_role acessa", async (table) => {
    for (const role of ["anon", "authenticated", "partner"]) {
      await expect(as(role, ADMIN, `SELECT * FROM ${table}`)).rejects.toThrow(/permission denied/);
    }
    expect(await as("service_role", "", `SELECT * FROM ${table}`)).toHaveLength(1);
  });

  it("histórico de importação: a equipe lê, estudante não vê, ninguém grava", async () => {
    expect(await as("authenticated", ADMIN, "SELECT * FROM etl_run_logs")).toHaveLength(1);
    expect(await as("authenticated", OPERATOR, "SELECT * FROM etl_run_logs")).toHaveLength(1);
    expect(await as("authenticated", STUDENT, "SELECT * FROM etl_run_logs")).toHaveLength(0);
    await expect(as("anon", "", "SELECT * FROM etl_run_logs")).rejects.toThrow(/permission denied/);
    await expect(as("authenticated", ADMIN, "DELETE FROM etl_run_logs")).rejects.toThrow(/permission denied/);
  });

  it("RPC recusa estudante e aceita equipe, service_role e cron", async () => {
    await reset();
    await expect(stop("authenticated", STUDENT)).rejects.toThrow(/Sem permissão/);
    expect(await status()).toBe("running");
    for (const [role, uid] of [["authenticated", ADMIN], ["authenticated", OPERATOR], ["service_role", ""]]) {
      await reset();
      await stop(role, uid);
      expect(await status()).not.toBe("running");
    }
    await reset();
    await db.query("SELECT public.etl_reap_stale_runs('0 seconds'::interval)");
    expect(await status()).not.toBe("running");
  });
});
