import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { escPos, privateAddress } from "../src/server/printing.ts";
import { parseCsv } from "../src/shared/index.ts";
import { openShop, sale, today, type Call, type Shop } from "../src/testing/index.ts";
import { readItemsCsv } from "../src/ui/items.tsx";

let shop: Shop;
let owner: Call, manager: Call, cashier: Call;
beforeAll(async () => {
  shop = await openShop();
  [owner, manager, cashier] = await Promise.all([shop.as("owner"), shop.as("manager"), shop.as("cashier")]);
  for (const who of [owner, manager, cashier]) await who("POST", "/api/shift/open", { openingFloat: 0 });
});
afterAll(() => shop.close());

const customer = async (over: object = {}) =>
  (await manager("POST", "/api/customers", { id: randomUUID(), name: "Imran", phone: "0300 1234567", creditLimit: 50_000, ...over })).body;
const owes = async (id: string) => (await cashier("GET", `/api/customers/${id}`)).body.customer.balance;
const onAccount = (item: { id: string }, qty: number, total: number, customerId: string | null) =>
  sale(item, qty, total, { customerId, payments: [{ method: "account", tendered: total }] });
const pay = (amount: number, over: object = {}) => ({ id: randomUUID(), method: "cash", amount, note: "", ...over });

describe("selling on account", () => {
  it("adds to what the customer owes, and payments take it off", async () => {
    const [tea, imran] = [await shop.item(), await customer()];
    expect((await cashier("POST", "/api/sales", onAccount(tea, 3_000, 30_000, imran.id))).status).toBe(201);
    expect(await owes(imran.id)).toBe(30_000);
    const payment = pay(12_000);
    for (let i = 0; i < 2; i++) expect((await cashier("POST", `/api/customers/${imran.id}/payments`, payment)).body.balance).toBe(18_000);
    expect((await cashier("POST", `/api/customers/${imran.id}/payments`, { ...payment, amount: 1 })).body.code).toBe("already_saved");
    const { body } = await cashier("GET", `/api/customers/${imran.id}`);
    expect(body.entries.map((e: { kind: string; amount: number }) => [e.kind, e.amount])).toEqual([["payment", -12_000], ["sale", 30_000]]);
  });

  it("needs a customer, and stops a cashier at the credit limit", async () => {
    const [tea, imran] = [await shop.item(), await customer()];
    expect((await cashier("POST", "/api/sales", onAccount(tea, 1_000, 10_000, null))).body.code).toBe("no_customer");
    expect((await cashier("POST", "/api/sales", onAccount(tea, 6_000, 60_000, imran.id))).body.code).toBe("credit_limit");
    expect((await manager("POST", "/api/sales", onAccount(tea, 6_000, 60_000, imran.id))).status).toBe(201);
  });

  it("answers a double press the same way, even when the first one used up the limit", async () => {
    const [tea, imran] = [await shop.item(), await customer()];
    const body = onAccount(tea, 5_000, 50_000, imran.id);
    const tries = await Promise.all([1, 2, 3].map(() => cashier("POST", "/api/sales", body)));
    expect(tries.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(await owes(imran.id)).toBe(50_000);
  });

  it("keeps customers inside their branch when a product asks for it", async () => {
    const own = await openShop({ customers: (sql, me) => sql`customers.note = '' or customers.note = ${me.role}` });
    try {
      const [boss, till] = [await own.as("manager"), await own.as("cashier")];
      await till("POST", "/api/shift/open", { openingFloat: 0 });
      const make = async (note: string) => (await boss("POST", "/api/customers", { id: randomUUID(), name: "Imran", note })).body.id as string;
      const [mine, theirs] = [await make("cashier"), await make("manager")];
      const tea = await own.item();
      const buy = (customerId: string) => till("POST", "/api/sales", sale(tea, 1_000, 10_000, { customerId }));
      expect((await till("GET", "/api/customers?q=Imran")).body.map((c: { id: string }) => c.id)).toEqual([mine]);
      const all = (id: string) => Promise.all([till("GET", `/api/customers/${id}`), till("PATCH", `/api/customers/${id}`, { phone: "1" }), till("POST", `/api/customers/${id}/payments`, pay(100)), buy(id)]);
      expect((await all(mine)).map((r) => r.status)).toEqual([200, 200, 201, 201]);
      expect((await all(theirs)).map((r) => r.status)).toEqual([404, 404, 404, 404]);
    } finally {
      await own.close();
    }
  });

  it("does not sell to a customer who was removed", async () => {
    const [tea, imran] = [await shop.item(), await customer()];
    await manager("PATCH", `/api/customers/${imran.id}`, { active: false });
    expect((await cashier("POST", "/api/sales", onAccount(tea, 1_000, 10_000, imran.id))).body.code).toBe("customer_gone");
  });

  it("holds the limit when two tills sell to the same customer at once", async () => {
    const [tea, imran] = [await shop.item(), await customer()];
    const till2 = await shop.as("cashier2");
    await till2("POST", "/api/shift/open", { openingFloat: 0 });
    const both = await Promise.all([cashier, till2, cashier, till2].map((till) => till("POST", "/api/sales", onAccount(tea, 3_000, 30_000, imran.id))));
    expect(both.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await owes(imran.id)).toBe(30_000);
  });

  it("refunds to the account, not in cash that never came in", async () => {
    const [tea, imran] = [await shop.item(), await customer()];
    const { body: sold } = await manager("POST", "/api/sales", onAccount(tea, 2_000, 20_000, imran.id));
    const back = { id: randomUUID(), lines: [{ lineId: sold.lines[0].id, qty: 1_000 }], reason: "Damaged" };
    expect((await manager("POST", `/api/sales/${sold.id}/refund`, { ...back, method: "cash" })).body.code).toBe("not_paid");
    expect((await manager("POST", `/api/sales/${sold.id}/refund`, { ...back, method: "account" })).status).toBe(201);
    expect(await owes(imran.id)).toBe(10_000);
  });

  it("takes no advance for a customer who was removed, but still answers a retry", async () => {
    const gone = await customer();
    const paid = { id: randomUUID(), method: "cash", amount: 5_000 };
    const url = `/api/customers/${gone.id}`;
    await cashier("POST", `${url}/payments`, paid);
    await manager("POST", `${url}/payments`, { id: randomUUID(), method: "bank", amount: -5_000 });
    await manager("PATCH", url, { active: false });
    expect((await cashier("POST", `${url}/payments`, paid)).status).toBe(201);
    expect((await cashier("POST", `${url}/payments`, { ...paid, id: randomUUID() })).body.code).toBe("customer_removed");
  });

  it("keeps corrections, credit limits and paying out for managers", async () => {
    const imran = await customer();
    const url = `/api/customers/${imran.id}`;
    expect((await cashier("POST", `${url}/payments`, pay(-5_000, { method: "adjust", note: "Old book" }))).status).toBe(403);
    expect((await cashier("PATCH", url, { creditLimit: 9_000_000 })).status).toBe(403);
    expect((await cashier("PATCH", url, { phone: "0301" })).status).toBe(200);
    expect((await manager("POST", `${url}/payments`, pay(-5_000, { method: "adjust", note: "Old book" }))).body.balance).toBe(5_000);
    expect((await manager("PATCH", url, { active: false })).body.code).toBe("has_balance");
    await cashier("POST", `${url}/payments`, pay(8_000));
    expect((await cashier("POST", `${url}/payments`, pay(-3_000))).status).toBe(403);
    expect((await manager("POST", `${url}/payments`, pay(-4_000))).body.code).toBe("no_advance");
    expect((await manager("POST", `${url}/payments`, pay(-3_000))).body.balance).toBe(0);
  });

  it("counts cash from accounts in the drawer, and shows it in the reports", async () => {
    const own = await openShop();
    const till = await own.as("manager");
    await till("POST", "/api/shift/open", { openingFloat: 1_000 });
    const { body: imran } = await till("POST", "/api/customers", { id: randomUUID(), name: "Imran" });
    await till("POST", `/api/customers/${imran.id}/payments`, pay(7_000));
    await till("POST", `/api/customers/${imran.id}/payments`, pay(2_000, { method: "bank" }));
    expect((await till("POST", "/api/shift/close", { counted: 8_000 })).body.shift).toMatchObject({ expected: 8_000, cashCollected: 7_000 });
    expect((await till("GET", `/api/reports?${today()}`)).body.collected).toEqual([{ method: "cash", amount: 7_000 }, { method: "bank", amount: 2_000 }]);
    await own.close();
  });

  it("needs an open drawer for cash, but not for a bank transfer or an account", async () => {
    const own = await openShop();
    const office = await own.as("manager");
    const [tea, { body: imran }] = [await own.item(), await office("POST", "/api/customers", { id: randomUUID(), name: "Imran" })];
    expect((await office("POST", "/api/sales", onAccount(tea, 1_000, 10_000, imran.id))).status).toBe(201);
    expect((await office("POST", `/api/customers/${imran.id}/payments`, pay(4_000))).body.code).toBe("no_shift");
    expect((await office("POST", `/api/customers/${imran.id}/payments`, pay(4_000, { method: "bank" }))).body.balance).toBe(6_000);
    expect((await office("GET", `/api/reports?${today()}`)).body).toMatchObject({ total: 10_000, collected: [{ method: "bank", amount: 4_000 }] });
    await own.close();
  });

  it("finds people by part of a name or number, and is not confused by wildcards", async () => {
    await customer({ name: "Zubaida 100%", phone: "0345 999" });
    for (const q of ["zub", "345 9", "100%"]) expect((await cashier("GET", `/api/customers?q=${encodeURIComponent(q)}`)).body).toHaveLength(1);
    expect((await cashier("GET", "/api/customers?q=%25_%25")).body).toHaveLength(0);
  });
});

describe("branches", () => {
  it("keeps stock, sales and drawers apart", async () => {
    const own = await openShop();
    const [boss, mgr, till] = await Promise.all([own.as("owner"), own.as("manager"), own.as("cashier")]);
    const { body: city } = await boss("POST", "/api/branches", { name: "City" });
    const staff = (await boss("GET", "/api/staff")).body as { id: string; code: string }[];
    const move = (code: string) => boss("PATCH", `/api/staff/${staff.find((s) => s.code === code)!.id}`, { branchId: city.id });
    const tea = await own.item({ stock: 10_000 });
    const stockFor = async (who: Call) => (await who("GET", "/api/items")).body[0].stock;

    const send = { kind: "transfer", id: randomUUID(), qty: 4_000, toBranch: city.id };
    for (let i = 0; i < 2; i++) expect((await mgr("POST", `/api/items/${tea.id}/stock`, send)).body.stock).toBe(6_000);
    expect((await mgr("POST", `/api/items/${tea.id}/stock`, { ...send, id: randomUUID(), qty: 7_000 })).body.code).toBe("not_enough");

    await till("POST", "/api/shift/open", { openingFloat: 0 });
    expect((await move("cashier")).body.code).toBe("shift_open");
    await till("POST", "/api/shift/close", { counted: 0 });
    expect((await move("cashier")).status).toBe(200);
    expect(await stockFor(till)).toBe(4_000);
    await till("POST", "/api/shift/open", { openingFloat: 0 });
    expect((await till("POST", "/api/sales", sale(tea, 1_000, 10_000))).body.branchName).toBe("City");
    expect([await stockFor(till), await stockFor(mgr)]).toEqual([3_000, 6_000]);

    // The manager of the main branch sees nothing of the other one; the owner sees both.
    expect((await mgr("GET", `/api/sales?${today()}&branch=${city.id}`)).body).toEqual([]);
    expect((await mgr("GET", `/api/reports?${today()}`)).body.sales).toBe(0);
    expect((await mgr("GET", "/api/shifts/open")).body).toEqual([]);
    expect((await boss("GET", `/api/reports?${today()}&branch=${city.id}`)).body.sales).toBe(1);
    const [cityOnly] = (await boss("GET", `/api/sales?${today()}&branch=${city.id}`)).body;
    expect((await mgr("GET", `/api/sales/${cityOnly.id}`)).status).toBe(404);
    const back = { id: randomUUID(), method: "card", reason: "x", lines: [{ lineId: (await boss("GET", `/api/sales/${cityOnly.id}`)).body.lines[0].id, qty: 1_000 }] };
    expect((await mgr("POST", `/api/sales/${cityOnly.id}/refund`, back)).status).toBe(404);
    const [drawer] = (await boss("GET", "/api/shifts/open")).body;
    expect((await mgr("POST", `/api/shifts/${drawer.id}/close`, { counted: 0 })).body.code).toBe("no_shift");
    expect((await boss("PATCH", `/api/branches/${city.id}`, { active: false })).body.code).toBe("branch_in_use");
    const { body: shut } = await boss("POST", "/api/branches", { name: "Shut" });
    await boss("PATCH", `/api/branches/${shut.id}`, { active: false });
    expect((await boss("POST", "/api/staff", { code: "ghost", name: "Ghost", role: "cashier", secret: "246810", branchId: shut.id })).body.code).toBe("branch_closed");
    expect((await boss("PATCH", `/api/staff/${staff.find((s) => s.code === "cashier2")!.id}`, { branchId: shut.id })).body.code).toBe("branch_closed");
    await own.close();
  });

  it("keeps the activity log with the branch when a person moves", async () => {
    const own = await openShop();
    const [boss, mgr] = await Promise.all([own.as("owner"), own.as("manager")]);
    const { body: city } = await boss("POST", "/api/branches", { name: "City" });
    const { body: staff } = await boss("GET", "/api/staff");
    const owner = staff.find((s: { code: string }) => s.code === "owner");
    await own.sql`update staff set branch_id = ${city.id} where id = ${owner.id}`;
    const seen = async () => JSON.stringify((await mgr("GET", `/api/audit?${today()}`)).body);
    // The owner has gone to City, but what they did in Main is still Main's to read.
    expect(await seen()).toContain("branch.create");
    await own.sql`update staff set branch_id = ${city.id} where code = 'manager'`;
    expect(await seen()).not.toContain("branch.create");
    await own.close();
  });
});

describe("importing items", () => {
  it("reads a spreadsheet with its columns in any order", () => {
    expect(parseCsv('\uFEFFa,"b, ""c""\nd"\r\n\r\n1,2')).toEqual([["a", 'b, "c"\nd'], ["1", "2"]]);
    expect(readItemsCsv("Price,Name,Tax %,Stock\n\"1,250.50\",Rice,18,2.5")).toMatchObject([{ name: "Rice", price: 125_050, taxRate: 18_000, stock: 2_500 }]);
    expect(Object.keys(readItemsCsv("Name,Price,Cost\nRice,10,")[0]!)).toEqual(["id", "name", "price"]);
    expect(() => readItemsCsv("Name\nRice")).toThrow("Name and Price");
    expect(() => readItemsCsv("Name,Price\nRice,cheap")).toThrow("Row 1: Price: cheap");
  });

  it("adds new items, updates known barcodes, and leaves their stock alone", async () => {
    const tea = await shop.item({ barcode: "555", stock: 9_000 });
    const row = () => ({ id: randomUUID(), unit: "pc", cost: 0, taxRate: 0, reorderLevel: 0, stock: 1_000 });
    const good = [{ ...row(), name: "Tea new", barcode: "555", price: 11_000 }, { ...row(), name: "Rice", barcode: "", price: 5_000 }];
    expect((await manager("POST", "/api/items/import", { items: [...good, { ...row(), name: "", barcode: "", price: 1 }] })).body.message).toContain("Row 3");
    expect((await manager("POST", "/api/items/import", { items: good })).body).toEqual({ added: 1, updated: 1 });
    const items = (await manager("GET", "/api/items")).body;
    expect(items.find((i: { id: string }) => i.id === tea.id)).toMatchObject({ name: "Tea new", price: 11_000, stock: 9_000 });
    expect(items.find((i: { name: string }) => i.name === "Rice")).toMatchObject({ stock: 1_000 });
  });

  it("changes only what the spreadsheet says, and logs the prices", async () => {
    const ghee = await shop.item({ name: "Ghee", barcode: "777", unit: "kg", cost: 50_000, taxRate: 18_000, category: "Grocery", reorderLevel: 3_000, price: 60_000 });
    const service = await shop.item({ name: "Repair", barcode: "778", trackStock: false, stock: 0 });
    await manager("PATCH", `/api/items/${service.id}`, { active: false });
    await manager("POST", "/api/items/import", { items: readItemsCsv("Barcode,Name,Price\n777,Ghee,650\n778,Repair,100") });
    const items = (await manager("GET", "/api/items?all=1")).body;
    expect(items.find((i: { id: string }) => i.id === ghee.id)).toMatchObject({ price: 65_000, unit: "kg", cost: 50_000, taxRate: 18_000, category: "Grocery", reorderLevel: 3_000 });
    expect(items.find((i: { id: string }) => i.id === service.id)).toMatchObject({ trackStock: false, active: false });
    const [log] = await shop.sql`select detail from audit_log where entity_id = ${ghee.id} and action = 'item.update'`;
    expect(log!.detail).toMatchObject({ from: { price: 60_000 }, to: { price: 65_000 } });
  });

  it("adds nothing twice when the answer got lost and the file is sent again", async () => {
    const items = readItemsCsv("Name,Price,Stock\nLoose salt,30,5\nLoose sugar,150,7");
    for (let i = 0; i < 2; i++) expect((await manager("POST", "/api/items/import", { items })).body.added).toBe(2);
    expect((await manager("GET", "/api/items")).body.filter((i: { name: string }) => i.name.startsWith("Loose")).map((i: { stock: number }) => i.stock)).toEqual([5_000, 7_000]);
  });

  it("does not deadlock with refunds of the same items", async () => {
    const items = await Promise.all(Array.from({ length: 6 }, (_, i) => shop.item({ name: `Bulk ${i}`, barcode: `90${i}` })));
    const lines = items.map((i) => ({ itemId: i.id, qty: 5_000 }));
    const sold = (await Promise.all(Array.from({ length: 6 }, async () => (await manager("POST", "/api/sales", { ...sale(items[0]!, 1, 300_000), lines })).body)));
    const results = await Promise.all(sold.flatMap((s, n) => [
      manager("POST", `/api/sales/${s.id}/refund`, { id: randomUUID(), method: "cash", reason: "x",
        lines: (n % 2 ? s.lines : s.lines.toReversed()).map((l: { id: string }) => ({ lineId: l.id, qty: 5_000 })) }),
      manager("POST", "/api/items/import", { items: items.map((i, k) => ({ id: randomUUID(), name: i.name, barcode: `90${k}`, price: 10_000 })) }),
    ]));
    expect(results.filter((r) => r.status >= 300).map((r) => r.body)).toEqual([]);
  });

  it("sells services without counting stock", async () => {
    const repair = await shop.item({ name: "Repair", trackStock: false, stock: 0 });
    const { body: sold } = await manager("POST", "/api/sales", sale(repair, 1_000, 10_000));
    await manager("POST", `/api/sales/${sold.id}/refund`, { id: randomUUID(), lines: [{ lineId: sold.lines[0].id, qty: 1_000 }], method: "cash", reason: "x" });
    expect(await shop.sql`select 1 from stock_movements where item_id = ${repair.id}`).toHaveLength(0);
  });
});

describe("the receipt printer", () => {
  it("may only be on the shop's own network", async () => {
    expect(["192.168.1.50", "10.0.0.9", "172.20.0.1"].every(privateAddress)).toBe(true);
    expect(["127.0.0.1", "8.8.8.8", "169.254.169.254", "172.32.0.1", "localhost", "192.168.1.1@evil.com", "0x0a000001"].some(privateAddress)).toBe(false);
    const { body: settings } = await owner("GET", "/api/settings");
    expect((await owner("PUT", "/api/settings", { ...settings, printerHost: "169.254.169.254" })).status).toBe(400);
    expect((await cashier("POST", "/api/print", { openDrawer: true })).body.code).toBe("no_printer");
  });

  it("gets a picture in small strips, then a cut", async () => {
    const job = escPos(Buffer.alloc(72 * 200, 0xff), 576, true);
    expect([...job.subarray(0, 7)]).toEqual([0x1b, 0x40, 0x1b, 0x70, 0, 25, 250]);
    expect([...job.subarray(7, 15)]).toEqual([0x1d, 0x76, 0x30, 0, 72, 0, 128, 0]);
    expect([...job.subarray(15 + 72 * 128, 23 + 72 * 128)]).toEqual([0x1d, 0x76, 0x30, 0, 72, 0, 72, 0]);
    expect([...job.subarray(-3)]).toEqual([0x1d, 0x56, 1]);
    // Really goes over a socket, whole.
    const got = await new Promise<Buffer>((done) => {
      const chunks: Buffer[] = [];
      const printer = createServer((s) => s.on("data", (c) => chunks.push(c)).on("end", () => { printer.close(); done(Buffer.concat(chunks)); }))
        .listen(0, "127.0.0.1", async () => {
          const { send } = await import("../src/server/printing.ts");
          await send("127.0.0.1", job, (printer.address() as { port: number }).port);
        });
    });
    expect(got.equals(job)).toBe(true);
  });

  it("counts as printed on a printer that never hangs up, and as failed on one that takes nothing", async () => {
    const { send } = await import("../src/server/printing.ts");
    const open = await new Promise<ReturnType<typeof createServer>>((ready) => {
      const printer = createServer({ allowHalfOpen: true }, (s) => s.resume()).listen(0, "127.0.0.1", () => ready(printer));
    });
    const { port } = open.address() as { port: number };
    await expect(send("127.0.0.1", Buffer.from("receipt"), port)).resolves.toBeUndefined();
    open.close();
    await expect(send("127.0.0.1", Buffer.from("receipt"), 1)).rejects.toThrow();
  });
});
