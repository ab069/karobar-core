import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres, { type Sql, type TransactionSql } from "postgres";

export type Db = Sql<{ bigint: number }>;
export type Tx = TransactionSql<{ bigint: number }>;

export function connect(databaseUrl: string): Db {
  return postgres(databaseUrl, {
    onnotice: () => {},
    transform: postgres.camel,
    types: {
      // Every bigint here is money or a quantity. Refuse to round one silently.
      bigint: {
        to: 20,
        from: [20],
        serialize: (n: number) => String(n),
        parse: (text: string) => {
          const n = Number(text);
          if (!Number.isSafeInteger(n)) throw new RangeError("number too large");
          return n;
        },
      },
    },
  }) as Db;
}

const coreMigrations = fileURLToPath(new URL("../../migrations", import.meta.url));

/** Applies pending migrations, the core's first. All or nothing, and safe if two servers start together. */
export async function migrate(sql: Db, product?: { name: string; dir: string }): Promise<void> {
  const sources = [{ name: "core", dir: coreMigrations }, ...(product ? [product] : [])];
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(715517)`;
    await tx`create table if not exists migrations (name text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await tx<{ name: string }[]>`select name from migrations`).map((r) => r.name));
    for (const { name, dir } of sources) {
      for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
        const id = `${name}/${file}`;
        if (done.has(id)) continue;
        await tx.unsafe(await readFile(join(dir, file), "utf8"));
        await tx`insert into migrations (name) values (${id})`;
      }
    }
  });
}

export async function audit(
  sql: Db | Tx, staffId: string | null, action: string, entityId: string | null, detail: Record<string, unknown> = {},
): Promise<void> {
  await sql`insert into audit_log (staff_id, action, entity_id, detail)
    values (${staffId}, ${action}, ${entityId}, ${sql.json(detail as postgres.JSONValue)})`;
}
