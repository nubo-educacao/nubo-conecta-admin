// @vitest-environment node
// NUB-RD-81: quem pode consultar a marca "Aluno Nubo", e o que a função devolve.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";

const migration = readFileSync(new URL("../../supabase/migrations/20261223164109_get_nubo_student_flags.sql", import.meta.url), "utf8");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TEAM, STUDENT] = [id(1), id(2)];
let db: PGlite;

async function flags(role: string, uid: string, sql = `ARRAY['${id(2)}','${id(3)}','${id(4)}','${id(99)}']::uuid[]`) {
  await db.exec(`SET test.uid='${uid}'; SET ROLE ${role};`);
  try {
    return (await db.query(`SELECT * FROM public.get_nubo_student_flags(${sql}) ORDER BY 1`)).rows;
  } finally {
    await db.exec("RESET ROLE; RESET test.uid;");
  }
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
    CREATE TABLE user_permissions (user_id uuid, permission text);
    CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text, is_nubo_student boolean);
    ALTER TABLE user_profiles ENABLE ROW LEVEL SECURITY;
    INSERT INTO user_permissions VALUES ('${TEAM}', 'Parceiros');
    INSERT INTO user_profiles VALUES ('${id(2)}', 'A', true), ('${id(3)}', 'B', false), ('${id(4)}', 'C', NULL);
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
  `);
  await db.exec(migration);
  await db.exec(migration);
}, 60_000);
afterAll(() => db?.close());

it("equipe com qualquer permissão recebe só o booleano; id sem cadastro não volta", async () => {
  expect(await flags("authenticated", TEAM)).toEqual([
    { user_id: id(2), is_nubo_student: true },
    { user_id: id(3), is_nubo_student: false },
    { user_id: id(4), is_nubo_student: false },
  ]);
});

it("estudante, parceiro e anônimo não consultam", async () => {
  await expect(flags("authenticated", STUDENT)).rejects.toThrow(/restrito à equipe/);
  await expect(flags("anon", "")).rejects.toThrow(/permission denied/);
});

it("recusa lista acima de 1000 ids", async () => {
  await expect(flags("authenticated", TEAM, "(SELECT array_agg(gen_random_uuid()) FROM generate_series(1, 1001))"))
    .rejects.toThrow(/Máximo de 1000/);
});
