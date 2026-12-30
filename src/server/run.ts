import { existsSync } from "node:fs";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { createOwner } from "./auth.ts";
import { connect, migrate } from "./db.ts";
import { createServer, type ServerOptions } from "./index.ts";

/** What makes one product different from another, shared by its server, its owner setup and its tests. */
export type Product = Pick<ServerOptions, "webRoot" | "migrations" | "roles" | "routes" | "onSale" | "customers">;

function databaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL, for example postgres://karobar:password@localhost:5432/karobar");
  return url;
}

/** Starts a product from environment variables. Safe choices are the default; anything weaker has to be asked for by name. */
export async function serve(product: Product): Promise<void> {
  const { env } = process;
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT must be a number from 1 to 65535");
  const { webRoot, ...rest } = product;
  const { app } = await createServer({
    ...rest, ...(webRoot && existsSync(webRoot) ? { webRoot } : {}),
    databaseUrl: databaseUrl(), secureCookies: env.ALLOW_HTTP !== "1", trustProxy: env.TRUST_PROXY === "1",
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());
  await app.listen({ host: env.HOST ?? "127.0.0.1", port });
}

/** Asks for the first owner's name, code and PIN, and saves them. */
export async function createOwnerFromTerminal(product: Product): Promise<void> {
  const sql = connect(databaseUrl());
  const input = createInterface({ input: stdin, output: stdout });
  // Reading line by line, unlike question(), also works when the answers are piped in.
  const lines = input[Symbol.asyncIterator]();
  const ask = async (question: string) => {
    stdout.write(question);
    const { value, done } = await lines.next();
    if (done) throw new Error("Stopped before all the questions were answered.");
    return value;
  };
  try {
    await migrate(sql, product.migrations);
    const name = await ask("Owner's name: ");
    const code = await ask("Staff code to sign in with: ");
    // The PIN is visible while typing; run this where nobody is looking over your shoulder.
    const secret = await ask("PIN, at least 6 characters: ");
    await createOwner(sql, { name, code, secret });
    console.log(`Done. Sign in as "${code.trim().toLowerCase()}".`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    input.close();
    await sql.end();
  }
}
