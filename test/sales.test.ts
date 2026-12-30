import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openShop, sale, type Call, type Shop } from "../src/testing/index.ts";

let shop: Shop;
let cashier: Call;
let cashier2: Call;
let manager: Call;
let owner: Call;
beforeAll(async () => {
  shop = await openShop();
  [cashier, cashier2, manager, owner] = await Promise.all(["cashier", "cashier2", "manager", "owner"].map(shop.as)) as [Call, Call, Call, Call];
  for (const call of [cashier, cashier2, manager]) await call("POST", "/api/shift/open", { openingFloat: 50_000 });
});
afterAll(() => shop.close());

const stockOf = async (id: string) => (await shop.sql<{ n: number }[]>`select sum(qty)::bigint as n from stock where item_id = ${id}`)[0]!.n;
const today = async () => {
  const [row] = await shop.sql<{ day: string }[]>`select to_char(now() at time zone 'Asia/Karachi', 'YYYY-MM-DD') as day`;
  return `from=${row!.day}&to=${row!.day}`;
};

describe("selling", () => {
  it("records the sale, gives change, and takes the goods off the shelf", async () => {
    const tea = await shop.item();
    const res = await cashier("POST", "/api/sales", sale(tea, 2_000, 20_000, { payments: [{ method: "cash", tendered: 50_000 }] }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ total: 20_000, payments: [{ method: "cash", amount: 20_000, tendered: 50_000 }] });
    expect(await stockOf(tea.id)).toBe(98_000);
  });

  it("charges once when the same sale is sent many times at once", async () => {
    const tea = await shop.item();
    const body = sale(tea, 1_000, 10_000);
    const tries = await Promise.all(Array.from({ length: 8 }, () => cashier("POST", "/api/sales", body)));
    expect(new Set(tries.map((t) => t.body.number)).size).toBe(1);
    expect(await stockOf(tea.id)).toBe(99_000);
    expect((await cashier("POST", "/api/sales", { ...body, lines: [{ itemId: tea.id, qty: 5_000 }] })).body.code).toBe("id_reused");
  });

  it("keeps stock right when two tills sell the same things in opposite order", async () => {
    const [a, b] = [await shop.item({ name: "A" }), await shop.item({ name: "B" })];
    const both = (first: { id: string }, second: { id: string }) =>
      sale(first, 1_000, 20_000, { lines: [{ itemId: first.id, qty: 1_000 }, { itemId: second.id, qty: 1_000 }] });
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      i % 2 ? cashier("POST", "/api/sales", both(a, b)) : cashier2("POST", "/api/sales", both(b, a))));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect([await stockOf(a.id), await stockOf(b.id)]).toEqual([70_000, 70_000]);
  });

  it("won't take a retry that settles something else", async () => {
    const tea = await shop.item();
    const body = sale(tea, 1_000, 10_000, { extra: { order: "A" } });
    expect((await cashier("POST", "/api/sales", body)).status).toBe(201);
    expect((await cashier("POST", "/api/sales", { ...body, extra: { order: "B" } })).body.code).toBe("id_reused");
  });

  it("answers what can't be stored with a plain message, and keeps reports working", async () => {
    const ring = await shop.item({ name: "Gold", cost: 100_000_000_000, price: 0, stock: 0 });
    expect((await manager("POST", "/api/items", { name: "Bad\u0000name", barcode: null, unit: "pc", price: 1, cost: 0, taxRate: 0, reorderLevel: 0 })).status).toBe(400);
    expect((await manager("GET", "/api/customers?q=%00")).status).toBe(400);
    expect((await manager("GET", "/api/sales?from=0000-01-01&to=2026-01-01")).status).toBe(400);
    expect((await manager("POST", "/api/sales", { ...sale(ring, 100_000_000, 0), payments: [] })).body.code).toBe("bad_amount");
    expect((await manager("POST", "/api/sales", { ...sale(ring, 1_000, 0), payments: [] })).status).toBe(201);
    expect((await manager("GET", `/api/reports?${await today()}`)).status).toBe(200);
  });

  it("charges the shop's price, whatever the browser says", async () => {
    const tea = await shop.item();
    expect((await cashier("POST", "/api/sales", sale(tea, 1_000, 1))).body.code).toBe("price_changed");
    expect(await stockOf(tea.id)).toBe(100_000);
  });

  it("splits a bill between card and cash", async () => {
    const tea = await shop.item();
    const pay = (card: number, cash: number) => cashier("POST", "/api/sales", sale(tea, 1_000, 10_000, {
      payments: [{ method: "card", tendered: card }, { method: "cash", tendered: cash }],
    }));
    expect((await pay(4_000, 7_000)).body.payments).toMatchObject([{ method: "card", amount: 4_000 }, { method: "cash", amount: 6_000 }]);
    expect((await pay(4_000, 5_999)).body.code).toBe("underpaid");
    expect((await pay(10_001, 100)).body.code).toBe("overpaid");
  });

  it("stops a cashier discounting past 10 percent", async () => {
    const tea = await shop.item();
    const with11 = () => sale(tea, 1_000, 8_900, { discount: 1_100 });
    expect((await cashier("POST", "/api/sales", with11())).body.code).toBe("discount_limit");
    expect((await manager("POST", "/api/sales", with11())).status).toBe(201);
  });

  it("needs an open drawer", async () => {
    expect((await owner("POST", "/api/sales", sale(await shop.item(), 1_000, 10_000))).body.code).toBe("no_shift");
  });

  it.each([[0], [-1_000], [1.5], ["1"], [1e18]])("refuses a quantity of %s", async (qty) => {
    expect((await cashier("POST", "/api/sales", sale(await shop.item(), qty as number, 10_000))).status).toBe(400);
  });

  it("does not show a cashier someone else's sale", async () => {
    const { body } = await cashier("POST", "/api/sales", sale(await shop.item(), 1_000, 10_000));
    expect((await cashier2("GET", `/api/sales/${body.id}`)).status).toBe(404);
    expect((await cashier2("GET", `/api/sales?${await today()}`)).body.map((s: { id: string }) => s.id)).not.toContain(body.id);
    expect((await manager("GET", `/api/sales/${body.id}`)).status).toBe(200);
  });
});

describe("refunds", () => {
  const refund = (lineId: string, qty: number) => ({ id: randomUUID(), lines: [{ lineId, qty }], method: "cash", reason: "Damaged" });

  it("gives back exactly what was paid, piece by piece, and no more", async () => {
    const tea = await shop.item({ price: 3_333, taxRate: 18_000 });
    const { body: sold } = await manager("POST", "/api/sales", sale(tea, 3_000, 8_999, { discount: 1_000 }));
    const back = [];
    for (let i = 0; i < 3; i++) back.push((await manager("POST", `/api/sales/${sold.id}/refund`, refund(sold.lines[0].id, 1_000))).body);
    for (const key of ["subtotal", "discount", "tax", "total"]) {
      expect(back.reduce((n, r) => n + r[key], 0), key).toBe(-sold[key]);
    }
    expect(await stockOf(tea.id)).toBe(100_000);
    expect((await manager("POST", `/api/sales/${sold.id}/refund`, refund(sold.lines[0].id, 1))).body.code).toBe("over_refund");
  });

  it("does not deadlock with a sale of the same goods in another order", async () => {
    const goods = await Promise.all([shop.item(), shop.item(), shop.item()]);
    const [a, b, c] = goods.toSorted((x, y) => (x.id < y.id ? -1 : 1));
    const order = (items: { id: string }[]) => sale(a!, 1, 30_000, { lines: items.map((i) => ({ itemId: i.id, qty: 1_000 })) });
    for (let round = 0; round < 8; round++) {
      const { body: sold } = await manager("POST", "/api/sales", order([c!, b!, a!]));
      const back = { ...refund("", 1), lines: sold.lines.map((l: { id: string }) => ({ lineId: l.id, qty: 1_000 })) };
      const both = await Promise.all([
        manager("POST", `/api/sales/${sold.id}/refund`, back),
        ...Array.from({ length: 3 }, () => cashier("POST", "/api/sales", order([a!, b!, c!]))),
      ]);
      expect(both.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    }
  });

  it("answers a retry even after the drawer was closed", async () => {
    const own = await openShop();
    const till = await own.as("manager");
    await till("POST", "/api/shift/open", { openingFloat: 0 });
    const { body: sold } = await till("POST", "/api/sales", sale(await own.item(), 1_000, 10_000));
    const refund = { id: randomUUID(), method: "cash", reason: "x", lines: [{ lineId: sold.lines[0].id, qty: 1_000 }] };
    await till("POST", `/api/sales/${sold.id}/refund`, refund);
    await till("POST", "/api/shift/close", { counted: 0 });
    expect((await till("POST", `/api/sales/${sold.id}/refund`, refund)).status).toBe(201);
    await own.close();
  });

  it("cannot be raced into paying out twice", async () => {
    const tea = await shop.item();
    const { body: sold } = await manager("POST", "/api/sales", sale(tea, 1_000, 10_000));
    const tries = await Promise.all(Array.from({ length: 6 }, () =>
      manager("POST", `/api/sales/${sold.id}/refund`, refund(sold.lines[0].id, 1_000))));
    expect(tries.filter((t) => t.status === 201)).toHaveLength(1);
    expect(await stockOf(tea.id)).toBe(100_000);
  });
});

describe("the cash drawer", () => {
  it("knows how much cash should be in it", async () => {
    const own = await openShop();
    const till = await own.as("manager");
    const tea = await own.item();
    await till("POST", "/api/shift/open", { openingFloat: 100_000 });
    const { body: sold } = await till("POST", "/api/sales", sale(tea, 3_000, 30_000, { payments: [{ method: "cash", tendered: 50_000 }] }));
    await till("POST", "/api/sales", sale(tea, 1_000, 10_000, { payments: [{ method: "card", tendered: 10_000 }] }));
    await till("POST", `/api/sales/${sold.id}/refund`, { id: randomUUID(), lines: [{ lineId: sold.lines[0].id, qty: 1_000 }], method: "cash", reason: "Damaged" });
    const out = { id: randomUUID(), direction: "out", amount: 5_000, reason: "Tea for staff" };
    await Promise.all([till("POST", "/api/shift/cash", out), till("POST", "/api/shift/cash", out)]);
    expect((await till("POST", "/api/shift/cash", { ...out, amount: 8_000 })).body.code).toBe("already_saved");
    const { body } = await till("POST", "/api/shift/close", { counted: 114_000 });
    expect(body.shift).toMatchObject({ expected: 115_000, counted: 114_000 });
    expect((await till("POST", "/api/sales", sale(tea, 1_000, 10_000))).body.code).toBe("no_shift");

    const report = (await till("GET", `/api/reports?${await today()}`)).body;
    expect(report).toMatchObject({ sales: 2, refunds: 1, total: 30_000, profit: 9_000, topItems: [{ name: "Tea", qty: 3_000 }] });
    expect(report.byMethod).toEqual([{ method: "cash", amount: 20_000 }, { method: "card", amount: 10_000 }]);
    await own.close();
  });
});

describe("a drawer someone left open", () => {
  it("can be closed by a manager, and only by a manager", async () => {
    const own = await openShop();
    const [owner, boss, till] = [await own.as("owner"), await own.as("manager"), await own.as("cashier")];
    await till("POST", "/api/shift/open", { openingFloat: 5_000 });
    const [person] = (await owner("GET", "/api/staff")).body.filter((s: { code: string }) => s.code === "cashier");
    await owner("PATCH", `/api/staff/${person.id}`, { active: false });
    const { body: drawers } = await boss("GET", "/api/shifts/open");
    expect(drawers).toMatchObject([{ staffName: "cashier" }]);
    const done = await boss("POST", `/api/shifts/${drawers[0].id}/close`, { counted: 4_000 });
    expect(done.body.shift).toMatchObject({ expected: 5_000, counted: 4_000 });
    expect((await boss("GET", "/api/shifts/open")).body).toEqual([]);
    await own.close();
  });
});

describe("the activity log", () => {
  it("can be searched past any amount of noise", async () => {
    const own = await openShop();
    const [boss, till] = [await own.as("manager"), await own.as("cashier")];
    await till("POST", "/api/shift/open", { openingFloat: 0 });
    const cash = (direction: string, amount: number) => till("POST", "/api/shift/cash", { id: randomUUID(), direction, amount, reason: "x" });
    await cash("out", 500_000);
    await Promise.all(Array.from({ length: 120 }, () => cash("in", 1)));
    const range = await today();
    expect((await boss("GET", `/api/audit?${range}&action=cash.out`)).body).toMatchObject([{ detail: { amount: -500_000 } }]);
    const seen = [];
    for (let page = (await boss("GET", `/api/audit?${range}`)).body; page.length > 0;
      page = (await boss("GET", `/api/audit?${range}&before=${page.at(-1).id}`)).body) seen.push(...page);
    expect(new Set(seen.map((e) => e.id)).size).toBe(seen.length);
    expect(seen.filter((e) => e.action.startsWith("cash."))).toHaveLength(121);
    await own.close();
  });
});

describe("stock", () => {
  it("receives goods and corrects a count", async () => {
    const tea = await shop.item({ stock: 0 });
    expect((await manager("POST", `/api/items/${tea.id}/stock`, { kind: "receive", id: randomUUID(), qty: 12_000, cost: 6_500 })).body).toMatchObject({ stock: 12_000, cost: 6_500 });
    expect((await manager("POST", `/api/items/${tea.id}/stock`, { kind: "count", stock: 10_000, reason: "Breakage" })).body.stock).toBe(10_000);
    const [ledger] = await shop.sql<{ n: number }[]>`select sum(qty)::bigint as n from stock_movements where item_id = ${tea.id}`;
    expect(ledger!.n).toBe(10_000);
  });

  it("adds goods once when the answer got lost and the form is sent again", async () => {
    const tea = await shop.item({ stock: 0 });
    const entry = { kind: "receive", id: randomUUID(), qty: 5_000, reason: "Bill 12" };
    for (let i = 0; i < 2; i++) expect((await manager("POST", `/api/items/${tea.id}/stock`, entry)).body.stock).toBe(5_000);
    expect((await manager("POST", `/api/items/${tea.id}/stock`, { ...entry, qty: 6_000 })).body.code).toBe("already_saved");
    expect(await stockOf(tea.id)).toBe(5_000);
    expect((await manager("POST", "/api/items", { ...tea, name: "Tea again" })).body.code).toBe("already_saved");
  });

  it("changes only the fields sent, and logs the old value", async () => {
    const tea = await shop.item({ barcode: "777" });
    const res = await manager("PATCH", `/api/items/${tea.id}`, { price: 12_000 });
    expect(res.body).toMatchObject({ price: 12_000, barcode: "777", name: "Tea", stock: 100_000 });
    const [entry] = (await manager("GET", `/api/audit?${await today()}`)).body;
    expect(entry).toMatchObject({ action: "item.update", detail: { from: { price: 10_000 }, to: { price: 12_000 } } });
  });

  it("says so when a barcode is taken", async () => {
    await shop.item({ barcode: "8961" });
    const res = await manager("POST", "/api/items", { name: "Other", barcode: "8961", unit: "pc", price: 1, cost: 0, taxRate: 0, reorderLevel: 0 });
    expect(res).toMatchObject({ status: 409, body: { code: "duplicate" } });
  });
});

it.each(["audit_log", "sales", "sale_lines", "payments", "stock_movements", "cash_movements"])("%s cannot be rewritten", async (table) => {
  await expect(shop.sql.unsafe(`delete from ${table}`)).rejects.toThrow("append-only");
  await expect(shop.sql.unsafe(`truncate ${table} cascade`)).rejects.toThrow("append-only");
});
