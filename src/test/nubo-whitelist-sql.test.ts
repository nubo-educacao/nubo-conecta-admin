// @vitest-environment node
// NUB-SUP-97 (whitelist) e NUB-RD-99 (dados para adiantar o cadastro).
// Parte das definições reais do production_baseline.sql para provar o antes e o depois.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const read = (path: string) =>
  readFileSync(new URL(`../../supabase/${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const baseline = read("production_baseline.sql");
const baselineFunction = (name: string) => {
  const start = baseline.indexOf(`CREATE OR REPLACE FUNCTION "public"."${name}"(`);
  if (start < 0) throw new Error(`${name} não está no baseline`);
  return baseline.slice(start, baseline.indexOf("\n$$;", start) + 4);
};

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ADMIN = id(1);
let db: PGlite;

async function as<T = Record<string, any>>(role: string, uid: string, sql: string, params: unknown[] = []) {
  await db.exec(`SET test.uid='${uid}'; SET ROLE ${role};`);
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec("RESET ROLE; RESET test.uid;");
  }
}
const importList = async (rows: unknown[]) =>
  (await as("authenticated", ADMIN, "SELECT public.import_nubo_students($1::jsonb) AS r", [JSON.stringify(rows)]))[0].r;
const addUser = (n: number, phone: string | null, confirmed = true) =>
  db.query("INSERT INTO auth.users VALUES ($1,$2,$3)", [id(n), phone, confirmed ? "2026-12-01" : null]);
const flag = async (n: number) =>
  (await db.query<{ f: boolean }>("SELECT is_nubo_student f FROM user_profiles WHERE id=$1", [id(n)])).rows[0].f;
const offer = async (n: number) =>
  (await as("authenticated", id(n), "SELECT public.get_my_nubo_prefill_offer() AS o"))[0].o.fields;
const respond = async (n: number, accept: boolean) =>
  (await as("authenticated", id(n), "SELECT public.respond_my_nubo_prefill($1,'v1') AS d", [accept]))[0].d;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE partner;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, phone text UNIQUE, phone_confirmed_at timestamptz);
    CREATE TABLE user_permissions (user_id uuid, permission text);
    CREATE TABLE user_profiles (
      id uuid PRIMARY KEY, full_name text, is_nubo_student boolean DEFAULT false,
      isdependent boolean DEFAULT false, parent_user_id uuid);
    CREATE TABLE nubo_student_whitelist (phone_number text PRIMARY KEY, created_at timestamptz DEFAULT now());
    INSERT INTO user_permissions VALUES ('${ADMIN}', 'Controle de usuários');
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role, partner;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role, partner;
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, partner;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, partner;
  `);
  for (const fn of ["clean_phone_number", "check_nubo_student_eligibility", "is_backoffice_admin", "import_nubo_students"]) {
    await db.exec(baselineFunction(fn));
  }
  await db.exec(`
    CREATE TRIGGER before_insert_user_profiles_check_nubo BEFORE INSERT ON user_profiles
      FOR EACH ROW EXECUTE FUNCTION check_nubo_student_eligibility();
    INSERT INTO nubo_student_whitelist (phone_number) VALUES (''), ('1455'), ('5511970000001'), ('1187000002');
  `);
}, 60_000);
afterAll(() => db?.close());

describe("whitelist de alunos Nubo", () => {
  it("reproduz o defeito antes da migration: telefone vazio marca qualquer pessoa", async () => {
    await addUser(90, "5521912345678");
    await db.query("INSERT INTO user_profiles (id) VALUES ($1)", [id(90)]);
    expect(await flag(90)).toBe(true);
    expect(await as("anon", "", "SELECT * FROM nubo_student_whitelist")).toHaveLength(4);
  });

  it("aplica as duas migrations, e aplicar de novo não falha", async () => {
    for (let i = 0; i < 2; i++) {
      await db.exec(read("migrations/20261222190429_harden_nubo_student_whitelist.sql"));
      await db.exec(read("migrations/20261222190511_nubo_student_prefill.sql"));
    }
  }, 30_000);

  it("não apaga linhas antigas e acrescenta a versão normalizada das válidas", async () => {
    const { rows } = await db.query<{ p: string }>("SELECT phone_number p FROM nubo_student_whitelist");
    expect(rows.map((r) => r.p).sort()).toEqual(
      ["", "11970000001", "11987000002", "1187000002", "1455", "5511970000001"].sort());
    expect(await flag(90)).toBe(true); // não desmarca ninguém
  });

  it.each([
    ["(11) 95408-1455", "11954081455"],
    ["+55 11 95408-1455", "11954081455"],
    ["011 95408-1455", "11954081455"],
    ["(11) 8540-1455", "11985401455"],
    ["55 99123-4567", "55991234567"],
    ["1195408145", null], // pode ser celular com um dígito faltando
    ["(11) 3222-1455", null],
    ["95408-1455", null],
    ["não tem", null],
    ["1,19540815E+10", null],
    ["11954081455 / 11988887777", null],
    ["+1 919 555 26711", null],
    ["", null],
    [null, null],
  ])("normaliza %s", async (input, expected) => {
    const { rows } = await db.query<{ p: string | null }>("SELECT normalize_br_phone($1) p", [input]);
    expect(rows[0].p).toBe(expected);
  });

  it("fecha tabelas e funções internas para todo papel de cliente", async () => {
    for (const role of ["anon", "authenticated", "partner"]) {
      for (const table of ["nubo_student_whitelist", "nubo_student_import", "nubo_prefill_responses"]) {
        await expect(as(role, id(90), `SELECT * FROM ${table}`)).rejects.toThrow(/permission denied/);
      }
      await expect(as(role, id(90), `SELECT * FROM nubo_prefill_candidate('${id(90)}')`)).rejects.toThrow(/permission denied/);
    }
    for (const role of ["anon", "partner"]) {
      await expect(as(role, "", "SELECT import_nubo_students('[]')")).rejects.toThrow(/permission denied/);
      await expect(as(role, "", "SELECT get_my_nubo_prefill_offer()")).rejects.toThrow(/permission denied/);
      await expect(as(role, "", "SELECT respond_my_nubo_prefill(true,'v1')")).rejects.toThrow(/permission denied/);
    }
    await expect(as("authenticated", id(90), "SELECT import_nubo_students('[]')")).rejects.toThrow(/restrito ao backoffice/);
  });

  it("importa, informa as linhas recusadas e marca só quem está na lista", async () => {
    await addUser(10, "5511954081455");
    await addUser(11, "551185401455"); // conta antiga, sem o nono dígito
    await addUser(12, "5521954081455"); // mesmo final, outro DDD
    for (const n of [10, 11, 12]) await db.query("INSERT INTO user_profiles (id) VALUES ($1)", [id(n)]);
    const result = await importList([
      { Phone: "(11) 95408-1455", line: 2 },
      { Phone: "+5511954081455", line: 3 },
      { Phone: "não tem", line: 4 },
      { Phone: "(11) 98540-1455", line: 5 },
      { Phone: "1455", line: 7 },
      { line: 8 },
    ]);
    expect(result).toMatchObject({
      imported_whitelist_entries: 2, already_listed: 0, rejected_lines: ["4", "7", "8"], updated_existing_profiles: 2,
    });
    expect([await flag(10), await flag(11), await flag(12)]).toEqual([true, true, false]);
    expect(await importList([{ Phone: "11954081455" }])).toMatchObject({
      imported_whitelist_entries: 0, already_listed: 1, updated_existing_profiles: 0,
    });
  });

  it("marca no cadastro quem já está na lista", async () => {
    await importList([{ Phone: "31988887777" }]);
    await addUser(13, "5531988887777");
    await as("authenticated", id(13), `INSERT INTO user_profiles (id) VALUES ('${id(13)}')`);
    expect(await flag(13)).toBe(true);
  });

  it("não deixa o estudante alterar a própria marca nem quebra o salvamento do perfil", async () => {
    await as("authenticated", id(12), `UPDATE user_profiles SET is_nubo_student=true, full_name='Ana' WHERE id='${id(12)}'`);
    expect(await flag(12)).toBe(false);
    await as("authenticated", id(12), `INSERT INTO user_profiles (id,full_name,is_nubo_student) VALUES ('${id(12)}','Bia',true)
      ON CONFLICT (id) DO UPDATE SET full_name=excluded.full_name, is_nubo_student=excluded.is_nubo_student`);
    expect(await flag(12)).toBe(false);
    await as("authenticated", id(10), `UPDATE user_profiles SET is_nubo_student=false WHERE id='${id(10)}'`);
    expect(await flag(10)).toBe(true);
    await as("authenticated", id(12), `INSERT INTO user_profiles (id,is_nubo_student) VALUES ('${id(14)}',true)`);
    expect(await flag(14)).toBe(false);
    const { rows } = await db.query<{ n: string }>("SELECT full_name n FROM user_profiles WHERE id=$1", [id(12)]);
    expect(rows[0].n).toBe("Bia");
  });
});

describe("dados para adiantar o cadastro", () => {
  const maria = { full_name: "  Maria   Souza ", birth_date: "2005-03-10", education: "Ensino Médio Completo", school_type: "Escola pública" };

  it("oferece só os nomes dos campos e entrega os valores apenas no aceite", async () => {
    expect(await importList([{ Phone: "41991110001", ...maria }])).toMatchObject({ entries_with_data: 1, ambiguous_phones: 0 });
    await addUser(20, "5541991110001");
    expect(await offer(20)).toEqual(["full_name", "birth_date", "education", "school_type"]);
    expect(await respond(20, true)).toEqual({ ...maria, full_name: "Maria Souza" });
    const { rows } = await db.query<any>("SELECT decision, text_version FROM nubo_prefill_responses WHERE user_id=$1", [id(20)]);
    expect(rows).toEqual([{ decision: "accepted", text_version: "v1" }]);
    // Quem aceitou e saiu antes de salvar pode pedir de novo.
    expect(await offer(20)).toHaveLength(4);
  });

  it("não pergunta de novo a quem recusou, nem entrega dados depois", async () => {
    await importList([{ Phone: "41991110002", ...maria }]);
    await addUser(21, "5541991110002");
    expect(await respond(21, false)).toBeNull();
    expect(await offer(21)).toEqual([]);
    expect(await respond(21, true)).toBeNull();
  });

  it("não oferece sem OTP confirmado, para dependente, menor de 12 ou só telefone na lista", async () => {
    const child = `${new Date().getFullYear() - 8}-01-01`;
    await importList([
      { Phone: "41991110003", ...maria }, { Phone: "41991110004", ...maria },
      { Phone: "41991110005", ...maria, birth_date: child }, { Phone: "41991110006" },
    ]);
    await addUser(22, "5541991110003", false);
    await addUser(23, "5541991110004");
    await db.query("INSERT INTO user_profiles (id,isdependent) VALUES ($1,true)", [id(23)]);
    await addUser(24, "5541991110005");
    await addUser(25, "5541991110006");
    await addUser(26, null);
    for (const n of [22, 23, 24, 25, 26]) {
      expect(await offer(n)).toEqual([]);
      expect(await respond(n, true)).toBeNull();
    }
  });

  it("não oferece nem guarda dados quando o telefone tem pessoas diferentes", async () => {
    expect(await importList([
      { Phone: "41991110007", ...maria }, { Phone: "41991110007", ...maria, full_name: "João Souza" },
    ])).toMatchObject({ entries_with_data: 0, ambiguous_phones: 1 });
    await addUser(27, "5541991110007");
    expect(await offer(27)).toEqual([]);
    const { rows } = await db.query<any>("SELECT full_name, birth_date FROM nubo_student_import WHERE phone_number='41991110007'");
    expect(rows).toEqual([{ full_name: null, birth_date: null }]);
  });

  it("descarta valor fora do formulário e data inválida; lista só de telefones preserva os dados", async () => {
    await importList([{ Phone: "41991110008", full_name: "Lia Reis", birth_date: "2005-13-40", education: "médio", school_type: "x" }]);
    await addUser(28, "5541991110008");
    expect(await offer(28)).toEqual(["full_name"]);
    await importList([{ Phone: "41991110008" }]);
    expect(await offer(28)).toEqual(["full_name"]);
  });

  it("recusa resposta malformada", async () => {
    await expect(as("authenticated", id(28), "SELECT respond_my_nubo_prefill(NULL,'v1')")).rejects.toThrow(/inválida/);
    await expect(as("authenticated", id(28), "SELECT respond_my_nubo_prefill(true,'<x>')")).rejects.toThrow(/inválida/);
  });
});
