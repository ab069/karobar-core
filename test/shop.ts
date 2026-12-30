import { randomUUID } from "node:crypto";
import { hash } from "@node-rs/argon2";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import { createServer, type Db } from "../src/server/index.ts";
import type { Item, Role } from "../src/shared/index.ts";

export type Call = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, body?: unknown) => Promise<{ status: number; body: any }>;
export interface Shop { app: FastifyInstance; sql: Db; as: (code: string) => Promise<Call>; item: (over?: object) => Promise<Item>; close: () => Promise<void> }

export const PIN = "246810";

/** A fresh shop in its own database, with one person in each role. */
export async function openShop(options: { trustProxy?: boolean } = {}): Promise<Shop> {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const admin = postgres(url.href, { max: 1 });
  const name = `shop_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  url.pathname = name;

  const { app, sql } = await createServer({ databaseUrl: url.href, secureCookies: true, logger: false, ...options });
  const secretHash = await hash(PIN);
  for (const role of ["owner", "manager", "cashier"] satisfies Role[]) {
    await sql`insert into staff ${sql({ code: role, name: role, role, secretHash })}`;
  }
  await sql`insert into staff ${sql({ code: "cashier2", name: "cashier2", role: "cashier", secretHash })}`;

  // One sign-in per person: the server limits sign-ins per address, and every test shares one.
  const sessions = new Map<string, Promise<Call>>();
  const as = (code: string) => {
    if (!sessions.has(code)) sessions.set(code, signIn(code));
    return sessions.get(code)!;
  };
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
  const manager = await as("manager");
  const item = async (over: object = {}) => {
    const res = await manager("POST", "/api/items", {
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

export const sale = (item: { id: string }, qty: number, total: number, over: object = {}) => ({
  id: randomUUID(), lines: [{ itemId: item.id, qty }], discount: 0, expectedTotal: total,
  payments: [{ method: "cash", tendered: total }], ...over,
});
