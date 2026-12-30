import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hash } from "@node-rs/argon2";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import { createOwner, createServer, type Db, type Product } from "../server/index.ts";
import { mergeRoles, type Item } from "../shared/index.ts";
import { urdu } from "../ui/phrases.ts";
import startPostgres from "./postgres.ts";

export type Call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown) => Promise<{ status: number; body: any }>;
export interface Shop {
  app: FastifyInstance;
  sql: Db;
  /** Signs in as the person whose code is given. There is one for each role, named after it, and "cashier2". */
  as: (code: string) => Promise<Call>;
  item: (over?: object) => Promise<Item>;
  close: () => Promise<void>;
}
export const PIN = "246810";
/** Yesterday to tomorrow, as a query string, so a test can't fail at midnight. */
export const today = () => {
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  return `from=${day(-1)}&to=${day(1)}`;
};

async function newDatabase() {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const admin = postgres(url.href, { max: 1 });
  const name = `shop_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  url.pathname = name;
  return { url: url.href, name };
}

/** A fresh shop in its own database, with one person in each role. */
export async function openShop(product: Product & { trustProxy?: boolean } = {}): Promise<Shop> {
  const { url, name } = await newDatabase();
  const { app, sql } = await createServer({ databaseUrl: url, secureCookies: true, logger: false, ...product });
  const secretHash = await hash(PIN);
  for (const role of Object.keys(mergeRoles(product.roles))) await sql`insert into staff ${sql({ code: role, name: role, role, secretHash })}`;
  await sql`insert into staff ${sql({ code: "cashier2", name: "cashier2", role: "cashier", secretHash })}`;

  // One sign-in per person: the server limits sign-ins per address, and every test shares one.
  const sessions = new Map<string, Promise<Call>>();
  const signIn = async (code: string): Promise<Call> => {
    const login = await app.inject({ method: "POST", url: "/api/login", headers: { "x-karobar": "1" }, payload: { code, secret: PIN } });
    const session = login.cookies.find((c) => c.name === "karobar_session")!.value;
    return async (method, path, body) => {
      const res = await app.inject({
        method, url: path, headers: { "x-karobar": "1" }, cookies: { karobar_session: session },
        ...(body === undefined ? {} : { payload: body as object }),
      });
      return { status: res.statusCode, body: res.body ? res.json() : null };
    };
  };
  const as = (code: string) => {
    if (!sessions.has(code)) sessions.set(code, signIn(code));
    return sessions.get(code)!;
  };
  const item = async (over: object = {}) => {
    const res = await (await as("manager"))("POST", "/api/items", {
      name: "Tea", barcode: null, unit: "pc", price: 10_000, cost: 7_000, taxRate: 0, reorderLevel: 0, stock: 100_000, ...over,
    });
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    return res.body as Item;
  };
  return { app, sql, as, item, close: async () => {
    await app.close();
    const cleanup = postgres(process.env.TEST_DATABASE_URL!, { max: 1 });
    await cleanup.unsafe(`drop database ${name} with (force)`);
    await cleanup.end();
  } };
}

/** The body of a cash sale of one item. */
export const sale = (item: { id: string }, qty: number, total: number, over: object = {}) => ({
  id: randomUUID(), lines: [{ itemId: item.id, qty }], discount: 0, expectedTotal: total,
  payments: [{ method: "cash", tendered: total }], ...over,
});

const NONE = "00000000-0000-0000-0000-000000000000";
/**
 * Checks who may call what. `least` maps "GET /api/orders/:id" to the roles allowed to use it.
 * Fails if the server has a product route that isn't listed, or if a role gets more or less than it should.
 */
export async function checkAccess(shop: Shop, least: Record<string, readonly string[]>, prefixes: string[]): Promise<string[]> {
  const problems: string[] = [];
  const same = (route: string) => route.split("?")[0]!.replace(/:\w+/g, ":id");
  const listed = new Set(Object.keys(least).map(same));
  for (const { method, url } of shop.app.guarded) {
    if (prefixes.some((p) => url.startsWith(p)) && !listed.has(same(`${method} ${url}`))) problems.push(`${method} ${url} is not in the list`);
  }
  const roles = (await shop.sql<{ role: string }[]>`select distinct role from staff`).map((r) => r.role);
  for (const [route, allowed] of Object.entries(least)) {
    const [method, path] = route.split(" ") as [Parameters<Call>[0], string];
    const url = path.replace(/:\w+/g, NONE);
    const anonymous = await shop.app.inject({ method, url, headers: { "x-karobar": "1" } });
    if (anonymous.statusCode !== 401) problems.push(`${route} answers people who are not signed in: ${anonymous.statusCode}`);
    for (const role of roles) {
      const { status } = await (await shop.as(role))(method, url, method === "GET" ? undefined : {});
      const may = role === "owner" || allowed.includes(role);
      if (may === (status === 403) || status >= 500) problems.push(`${route} answered ${status} to ${role}`);
    }
  }
  return problems;
}

/** Phrases in these screens and server files that have no Urdu yet. */
export function missingUrdu(files: string[], phrases: Record<string, string>): string[] {
  const source = files.map((f) => readFileSync(f, "utf8")).join("\n");
  const used = new Set<string>();
  for (const { index } of source.matchAll(/\bt\(/g)) {
    // Up to the bracket that closes this one, stepping over strings, so t(can(me, "x") ? "A" : "B") is read whole.
    let depth = 1;
    for (const [part] of source.slice(index + 2).matchAll(/"(?:[^"\\]|\\.)*"|[()]/g)) {
      if (part === "(") depth++;
      else if (part === ")") { if (--depth === 0) break; }
      else used.add(JSON.parse(part));
    }
  }
  for (const [, text] of source.matchAll(/new Error\("([^"]+)"\)/g)) if (!text!.includes("needs a")) used.add(text!);
  // Whole sentences the server answers with, from AppError and from zod checks.
  for (const [, text] of source.matchAll(/, "([A-Z][^"]* [^"]*)"\)/g)) used.add(text!);
  for (const [, text] of source.matchAll(/label: "([^"]+)"/g)) used.add(text!);
  for (const [, what] of source.matchAll(/notFound\("([^"]+)"\)/g)) used.add(`${what} not found`);
  // Codes such as "soon" or "orders.pay" are compared, not shown.
  return [...used].filter((p) => !/^([a-z_]+(\.[a-zA-Z]+)?|\W*)$/.test(p) && !Object.hasOwn(phrases, p) && !Object.hasOwn(urdu, p));
}

/** For Playwright's globalSetup: serves the built app from a new, empty shop with one owner. */
export async function serveForBrowser(product: Product, owner: { code: string; name: string }, port: number): Promise<() => Promise<void>> {
  const stopPostgres = await startPostgres();
  const { url } = await newDatabase();
  const { app, sql } = await createServer({ ...product, databaseUrl: url, secureCookies: false, logger: false });
  await createOwner(sql, { ...owner, secret: PIN });
  await app.listen({ port, host: "127.0.0.1" });
  return async () => {
    await app.close();
    await stopPostgres?.();
  };
}
