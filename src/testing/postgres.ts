import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer as listen } from "node:net";
import { join, resolve } from "node:path";

const run = (file: string, args: string[]) => new Promise<void>((done, fail) => {
  // Without "ignore", the database server would inherit our pipes and we would wait on them forever.
  spawn(file, args, { stdio: "ignore", windowsHide: true }).once("error", fail)
    .once("exit", (code) => (code === 0 ? done() : fail(new Error(`${file} stopped with code ${code}`))));
});
const freePort = () => new Promise<number>((done) => {
  const probe = listen().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => done(port));
  });
});

/**
 * Starts one real PostgreSQL for a whole test run, sets TEST_DATABASE_URL, and returns how to stop it.
 * Needs the embedded-postgres package. Creating a cluster is slow, so it is kept in node_modules/.cache.
 */
export default async function startPostgres(): Promise<(() => Promise<void>) | undefined> {
  if (process.env.TEST_DATABASE_URL) return undefined;
  const system = process.platform === "win32" ? "windows" : process.platform;
  const { initdb, pg_ctl } = await import(`@embedded-postgres/${system}-${process.arch}`) as { initdb: string; pg_ctl: string };

  const cache = resolve("node_modules/.cache/karobar-postgres");
  const data = join(cache, "data");
  const ready = join(cache, "ready");
  if (!existsSync(ready)) {
    await rm(cache, { recursive: true, force: true });
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "password"), "test");
    await run(initdb, ["-D", data, "-U", "postgres", "--auth=scram-sha-256", `--pwfile=${join(cache, "password")}`, "--encoding=UTF8", "--locale=C", "--no-sync"]);
    await writeFile(ready, "");
  }
  const port = await freePort();
  // Not syncing to disk is safe only because this data is thrown away.
  const options = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off -c synchronous_commit=off -c full_page_writes=off`;
  await run(pg_ctl, ["-D", data, "-l", join(cache, "log"), "-o", options, "-w", "-t", "60", "start"]);
  process.env.TEST_DATABASE_URL = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
  return () => run(pg_ctl, ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"]);
}
