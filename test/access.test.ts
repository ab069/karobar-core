import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { protectRoutes } from "../src/server/auth.ts";
import { mergeRoles } from "../src/shared/index.ts";
import { openShop, PIN, type Shop } from "../src/testing/index.ts";

let shop: Shop;
beforeAll(async () => { shop = await openShop(); });
afterAll(() => shop.close());

const none = "00000000-0000-0000-0000-000000000000";
const day = "from=2026-01-01&to=2026-01-02";
/** Every signed-in route, and the least powerful role that may use it. */
const routes = [
  ["GET", "/api/me", "cashier"], ["GET", "/api/settings", "cashier"], ["PUT", "/api/settings", "owner"],
  ["GET", "/api/staff", "owner"], ["POST", "/api/staff", "owner"], ["PATCH", `/api/staff/${none}`, "owner"],
  ["GET", "/api/items", "cashier"], ["POST", "/api/items", "manager"], ["PATCH", `/api/items/${none}`, "manager"],
  ["POST", `/api/items/${none}/stock`, "manager"],
  ["POST", "/api/sales", "cashier"], ["GET", `/api/sales?${day}`, "cashier"], ["GET", `/api/sales/${none}`, "cashier"],
  ["POST", `/api/sales/${none}/refund`, "manager"],
  ["GET", "/api/shift", "cashier"], ["POST", "/api/shift/open", "cashier"], ["POST", "/api/shift/cash", "cashier"],
  ["POST", "/api/shift/close", "cashier"],
  ["GET", "/api/roles", "owner"], ["GET", "/api/branches", "cashier"], ["POST", "/api/branches", "owner"], ["PATCH", `/api/branches/${none}`, "owner"],
  ["POST", "/api/items/import", "manager"], ["POST", "/api/print", "cashier"],
  ["GET", "/api/customers", "cashier"], ["POST", "/api/customers", "cashier"], ["GET", `/api/customers/${none}`, "cashier"],
  ["PATCH", `/api/customers/${none}`, "cashier"], ["POST", `/api/customers/${none}/payments`, "cashier"],
  ["GET", `/api/reports?${day}`, "manager"], ["GET", `/api/audit?${day}`, "manager"],
  ["GET", "/api/shifts/open", "manager"], ["POST", `/api/shifts/${none}/close`, "manager"],
] as const;

describe("who may call what", () => {
  it("covers every route the server has", () => {
    const same = (method: string, url: string) => `${method} ${url.split("?")[0]!.replace(none, ":id").replace(/:\w+/g, ":id")}`;
    const listed = new Set<string>(routes.map(([method, url]) => same(method, url)));
    const open = ["POST /api/login", "POST /api/logout", "GET /api/health"];
    expect(shop.app.guarded.length).toBeGreaterThan(30);
    expect(shop.app.guarded.map((r) => same(r.method, r.url)).filter((r) => !listed.has(r) && !open.includes(r))).toEqual([]);
  });

  it.each(routes)("%s %s needs at least %s", async (method, url, least) => {
    const anonymous = await shop.app.inject({ method, url, headers: { "x-karobar": "1" } });
    expect(anonymous.statusCode).toBe(401);
    const order = ["cashier", "manager", "owner"];
    for (const role of order) {
      const res = await (await shop.as(role))(method, url, method === "GET" ? undefined : {});
      if (order.indexOf(role) < order.indexOf(least)) expect(res.status, role).toBe(403);
      else expect([401, 403], role).not.toContain(res.status);
    }
  });

  it("will not start with a route that forgot its permission", () => {
    const app = Fastify();
    protectRoutes(app, shop.sql, mergeRoles({ waiter: ["orders.write"] }));
    expect(() => app.get("/api/oops", async () => "open")).toThrow("does not declare a permission");
    expect(() => app.get("/api/typo", { config: { permission: "order.write" } }, async () => "open")).toThrow("which no role has");
    app.get("/api/orders", { config: { permission: "orders.write" } }, async () => "fine");
  });
});

describe("signing in", () => {
  const login = (code: string, secret: string) =>
    shop.app.inject({ method: "POST", url: "/api/login", headers: { "x-karobar": "1" }, payload: { code, secret } });

  it("sets a cookie scripts cannot read and other sites cannot send", async () => {
    const [cookie] = (await login("owner", PIN)).cookies;
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict", path: "/" });
  });

  it("saves nothing under the name of someone who signed in from another tab", async () => {
    const [cookie] = (await login("cashier", PIN)).cookies;
    const ask = (person: string) => shop.app.inject({ url: "/api/me", headers: { "x-karobar-person": person }, cookies: { karobar_session: cookie!.value } });
    const idOf = async (code: string) => (await (await shop.as(code))("GET", "/api/me")).body.id as string;
    const answers = [await ask(await idOf("cashier")), await ask(await idOf("manager"))];
    expect(answers.map((r) => r.statusCode)).toEqual([200, 401]);
    expect(answers.map((r) => r.headers["cache-control"])).toEqual(["no-store", "no-store"]);
  });

  it("refuses changes that did not come from the app", async () => {
    const res = await shop.app.inject({ method: "POST", url: "/api/login", payload: { code: "owner", secret: PIN } });
    expect(res.json()).toMatchObject({ code: "bad_origin" });
  });

  it("locks a code after five wrong guesses, even sent all at once", async () => {
    const guesses = await Promise.all(Array.from({ length: 12 }, () => login("cashier2", "wrong-pin")));
    expect(guesses.filter((r) => r.statusCode === 401)).toHaveLength(5);
    expect((await login("cashier2", PIN)).statusCode).toBe(429);
    expect((await login("cashier", PIN)).statusCode).toBe(200);
  });

  it("slows down one address trying many codes", async () => {
    const tries = await Promise.all(Array.from({ length: 35 }, (_, i) => shop.app.inject({
      method: "POST", url: "/api/login", headers: { "x-karobar": "1" }, remoteAddress: "10.0.0.9", payload: { code: `guess${i}`, secret: "x" },
    })));
    expect(tries.filter((r) => r.statusCode === 429)).toHaveLength(5);
  });

  it("is not fooled by an address the client made up", async () => {
    const own = await openShop({ trustProxy: true });
    const tries = await Promise.all(Array.from({ length: 35 }, (_, i) => own.app.inject({
      method: "POST", url: "/api/login", remoteAddress: "10.0.0.2", payload: { code: `guess${i}`, secret: "x" },
      headers: { "x-karobar": "1", "x-forwarded-for": `1.2.3.${i}, 10.0.0.9` },
    })));
    expect(tries.filter((r) => r.statusCode === 429)).toHaveLength(5);
    await own.close();
  });

  it("answers the same way for an unknown code", async () => {
    expect((await login("nobody", "wrong-pin")).json()).toEqual((await login("manager", "wrong-pin")).json());
  });
});

describe("staff", () => {
  it("signs someone out the moment they are switched off", async () => {
    const owner = await shop.as("owner");
    const made = await owner("POST", "/api/staff", { code: "temp", name: "Temp", role: "cashier", secret: PIN });
    expect(made.status).toBe(201);
    expect(JSON.stringify(made.body)).not.toContain("argon2");
    const temp = await shop.as("temp");
    await owner("PATCH", `/api/staff/${made.body.id}`, { active: false });
    expect((await temp("GET", "/api/me")).status).toBe(401);
  });

  it("keeps at least one active owner", async () => {
    const owner = await shop.as("owner");
    const { body: me } = await owner("GET", "/api/me");
    expect((await owner("PATCH", `/api/staff/${me.id}`, { role: "cashier" })).body.code).toBe("last_owner");
    expect((await owner("PATCH", `/api/staff/${me.id}`, { active: false })).body.code).toBe("last_owner");
  });
});

it("hides cost prices from cashiers", async () => {
  await shop.item({ name: "Secret margin" });
  const { body } = await (await shop.as("cashier"))("GET", "/api/items");
  expect(body.length).toBeGreaterThan(0);
  expect(JSON.stringify(body)).not.toContain("cost");
});

it("answers what the database refuses in words, and hides the rest", async () => {
  const own = await openShop({ routes: (app, sql) => {
    app.get("/api/refuse/:code", { config: { permission: "public" } }, async (req) => {
      const { code } = req.params as { code: string };
      await sql.unsafe(`do $$ begin raise exception 'The room is closed' using errcode = '${code}'; end $$`);
    });
  } });
  const ask = async (code: string) => {
    const { status, body } = await (await own.as("owner"))("GET", `/api/refuse/${code}`);
    return [status, body.code, body.message.includes("The room is closed")];
  };
  expect(await ask("KB409")).toEqual([409, "refused", true]);
  expect(await ask("40P01")).toEqual([409, "busy", false]);
  expect(await ask("23P01")).toEqual([409, "overlap", false]);
  expect(await ask("P0001")).toEqual([500, "server_error", false]);
  await own.close();
});
