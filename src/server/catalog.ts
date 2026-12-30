import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { can, MAX_QTY, type Branch, type Item, type Me } from "../shared/index.ts";
import { getSettings, idParam, money } from "./common.ts";
import { audit, type Db, type Tx } from "./db.ts";
import { alreadySaved, AppError, explain, notFound } from "./errors.ts";
import { privateAddress } from "./printing.ts";

const itemFields = {
  name: z.string().trim().min(1).max(120),
  barcode: z.string().trim().max(64).nullable().transform((v) => v || null),
  unit: z.string().trim().min(1).max(12),
  alias: z.string().trim().max(120),
  category: z.string().trim().max(60),
  price: money,
  cost: money,
  taxRate: z.int().min(0).max(100_000),
  reorderLevel: z.int().min(0).max(MAX_QTY),
  trackStock: z.boolean(),
};
const newItem = z.object({
  ...itemFields, alias: itemFields.alias.default(""), category: itemFields.category.default(""), trackStock: itemFields.trackStock.default(true),
  stock: z.int().min(0).max(MAX_QTY).default(0),
});

/** The browser makes each row's id, so sending the same file again after a lost answer adds nothing twice. */
const importedItem = z.object({ ...itemFields, stock: newItem.shape.stock.unwrap() }).partial()
  .extend({ id: z.uuid(), name: itemFields.name, price: itemFields.price });

/** An item's columns, with the stock of one branch. */
export const itemColumns = (sql: Db | Tx, branchId: string) => sql`id, name, alias, barcode, unit, category, price, cost, tax_rate, reorder_level,
  track_stock, active, coalesce((select qty from stock where item_id = items.id and branch_id = ${branchId}), 0)::bigint as stock`;

/** Adds an item, with any opening stock in the caller's branch. Products call this to add their own details in the same transaction. */
export async function createItem(tx: Tx, me: Me, input: unknown): Promise<Item> {
  const { stock, ...fields } = newItem.extend({ id: z.uuid().optional() }).parse(input);
  const [created] = await tx<{ id: string }[]>`insert into items ${tx(fields)} on conflict (id) do nothing returning id`;
  if (!created) throw alreadySaved();
  if (stock > 0 && fields.trackStock) {
    await tx`insert into stock_movements (item_id, branch_id, kind, qty, reason, staff_id)
      values (${created.id}, ${me.branchId}, 'receive', ${stock}, 'Opening stock', ${me.id})`;
  }
  await audit(tx, me.id, "item.create", created.id, { ...fields, stock });
  return (await tx<Item[]>`select ${itemColumns(tx, me.branchId)} from items where id = ${created.id}`)[0]!;
}

/** Changes an item. Like createItem, for products to call with their own details. */
export async function updateItem(tx: Tx, me: Me, id: string, input: unknown): Promise<Item> {
  const body = z.object({ ...itemFields, active: z.boolean() }).partial().parse(input);
  const columns = itemColumns(tx, me.branchId);
  const [before] = await tx<Item[]>`select ${columns} from items where id = ${id} for update`;
  if (!before) throw notFound("Item");
  if (Object.keys(body).length === 0) return before; // only the product's own details changed
  const [after] = await tx<Item[]>`update items set ${tx(body)} where id = ${id} returning ${columns}`;
  const was = Object.fromEntries(Object.keys(body).map((k) => [k, before[k as keyof Item]]));
  await audit(tx, me.id, "item.update", id, { from: was, to: body });
  return after!;
}

export function catalogRoutes(app: FastifyInstance, sql: Db): void {
  app.get("/api/settings", { config: { permission: "signed-in" } }, () => getSettings(sql));

  app.put("/api/settings", { config: { permission: "settings.write" } }, async (req) => {
    const text = (max: number) => z.string().trim().max(max);
    const zones = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
    const body = z.object({
      shopName: text(80).min(1), address: text(200), phone: text(40), taxNo: text(40), receiptFooter: text(200),
      currency: z.string().regex(/^[A-Z]{3}$/),
      timezone: z.string().refine((v) => zones.has(v), "Unknown time zone"),
      pricesIncludeTax: z.boolean(),
      printerHost: text(15).refine((v) => v === "" || privateAddress(v), "Use the printer's address on your own network, such as 192.168.1.50").default(""),
      printerDots: z.union([z.literal(384), z.literal(576)]).default(576),
    }).parse(req.body);
    await sql.begin(async (tx) => {
      await tx`update settings set ${tx(body)}`;
      await audit(tx, req.me.id, "settings.update", null, body);
    });
    return getSettings(sql);
  });

  // ---- Branches

  app.get("/api/branches", { config: { permission: "signed-in" } }, async () =>
    sql<Branch[]>`select id, name, active from branches order by active desc, created_at, id`);

  const branchName = z.string().trim().min(1).max(80);
  app.post("/api/branches", { config: { permission: "settings.write" } }, async (req, reply) => {
    const body = z.object({ name: branchName }).parse(req.body);
    const branch = await sql.begin(async (tx) => {
      const [created] = await tx<Branch[]>`insert into branches (name) values (${body.name}) returning id, name, active`;
      await audit(tx, req.me.id, "branch.create", created!.id, body);
      return created;
    });
    return reply.code(201).send(branch);
  });

  app.patch("/api/branches/:id", { config: { permission: "settings.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ name: branchName, active: z.boolean() }).partial()
      .refine((b) => Object.keys(b).length > 0, "Nothing to change").parse(req.body);
    return sql.begin(async (tx) => {
      await tx`select 1 from branches order by id for update`;
      if (body.active === false) {
        const [busy] = await tx`select 1 from staff where branch_id = ${id} and active`;
        if (busy) throw new AppError(409, "branch_in_use", "Move this branch's staff to another branch first");
      }
      const [branch] = await tx<Branch[]>`update branches set ${tx(body)} where id = ${id} returning id, name, active`;
      if (!branch) throw notFound("Branch");
      await audit(tx, req.me.id, "branch.update", id, body);
      return branch;
    });
  });

  // ---- Items

  // shortcut: sends the whole catalogue so search and scanning are instant, page it past about 10,000 items
  app.get("/api/items", { config: { permission: "items.read" } }, async (req) => {
    const { all } = z.object({ all: z.literal("1").optional() }).parse(req.query);
    const items = await sql<Item[]>`select ${itemColumns(sql, req.me.branchId)} from items ${all ? sql`` : sql`where active`} order by name`;
    return can(req.me, "items.cost") ? items : items.map((item) => ({ ...item, cost: undefined }));
  });

  app.post("/api/items", { config: { permission: "items.write" } }, async (req, reply) =>
    reply.code(201).send(await sql.begin((tx) => createItem(tx, req.me, req.body))));

  app.patch("/api/items/:id", { config: { permission: "items.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    return sql.begin((tx) => updateItem(tx, req.me, id, req.body));
  });

  /**
   * Adds many items from a spreadsheet, or updates the ones whose barcode is already known. All or nothing.
   * A row says only what the spreadsheet said, so a price list can't wipe the tax and cost of what it updates.
   */
  app.post("/api/items/import", { bodyLimit: 2 * 1024 * 1024, config: { permission: "items.write" } }, async (req) => {
    const { items } = z.object({ items: z.array(z.unknown()).min(1).max(5_000) }).parse(req.body);
    const rows = items.map((item, i) => {
      const row = importedItem.safeParse(item);
      if (row.success) return row.data;
      throw new AppError(400, "invalid", `Row ${i + 1}: ${explain(row.error)}`);
    });
    const codes = rows.flatMap((r) => r.barcode ?? []);
    const twice = codes.find((c, i) => codes.indexOf(c) !== i);
    if (twice) throw new AppError(400, "invalid", `Barcode ${twice} is in the file more than once`);

    return sql.begin(async (tx) => {
      const known = new Map((await tx<{ id: string; barcode: string; name: string; price: number; cost: number }[]>`
        select id, barcode, name, price, cost from items where barcode = any(${codes}::text[]) order by id for no key update`).map((r) => [r.barcode, r]));
      const changes: Record<string, unknown>[] = [];
      let updated = 0;
      for (const { id, stock = 0, ...fields } of rows) {
        const existing = fields.barcode ? known.get(fields.barcode) : undefined;
        if (existing) {
          updated++;
          await tx`update items set ${tx(fields)} where id = ${existing.id}`;
          const to = { price: fields.price, cost: fields.cost ?? existing.cost };
          if (to.price !== existing.price || to.cost !== existing.cost) {
            changes.push({ staffId: req.me.id, action: "item.update", entityId: existing.id,
              detail: tx.json({ name: existing.name, from: { price: existing.price, cost: existing.cost }, to }) });
          }
        } else {
          const whole = { alias: "", barcode: null, unit: "pc", category: "", cost: 0, taxRate: 0, reorderLevel: 0, trackStock: true, ...fields };
          const [created] = await tx`insert into items ${tx({ id, ...whole })} on conflict (id) do nothing returning id`;
          if (created && stock > 0 && whole.trackStock) {
            await tx`insert into stock_movements (item_id, branch_id, kind, qty, reason, staff_id)
              values (${id}, ${req.me.branchId}, 'receive', ${stock}, 'Imported', ${req.me.id})`;
          }
        }
      }
      if (changes.length > 0) await tx`insert into audit_log ${tx(changes)}`;
      const result = { added: rows.length - updated, updated };
      await audit(tx, req.me.id, "item.import", null, result);
      return result;
    });
  });

  app.post("/api/items/:id/stock", { config: { permission: "stock.write" } }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const qty = z.int().min(1).max(MAX_QTY);
    const reason = z.string().trim().max(200).default("");
    const body = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("receive"), id: z.uuid(), qty, cost: money.optional(), reason }),
      // A stock count: say what is on the shelf, and the difference is recorded.
      z.object({ kind: z.literal("count"), stock: z.int().min(0).max(MAX_QTY), reason: z.string().trim().min(1, "Give a reason").max(200) }),
      z.object({ kind: z.literal("transfer"), id: z.uuid(), qty, toBranch: z.uuid(), reason }),
    ]).parse(req.body);
    const columns = itemColumns(sql, req.me.branchId);
    const item = await sql.begin(async (tx) => {
      const [row] = await tx<Item[]>`select ${columns} from items where id = ${id} for update`;
      if (!row) throw notFound("Item");
      if (!row.trackStock) throw new AppError(409, "no_stock", "This is a service, so it has no stock");
      // Read again now that the item is locked: the count above may be from before another till's sale.
      const [now] = await tx<{ qty: number }[]>`select qty from stock where item_id = ${id} and branch_id = ${req.me.branchId}`;
      const onShelf = now?.qty ?? 0;
      const move = (moveId: string, branchId: string, kind: string, by: number) => tx`
        insert into stock_movements (id, item_id, branch_id, kind, qty, reason, staff_id)
        values (${moveId}, ${id}, ${branchId}, ${kind}, ${by}, ${body.reason}, ${req.me.id})`;

      if (body.kind === "count") {
        const by = body.stock - onShelf;
        if (by === 0) throw new AppError(409, "no_change", "The count matches the stock already recorded");
        await move(randomUUID(), req.me.branchId, "adjust", by);
        await audit(tx, req.me.id, "stock.count", id, { name: row.name, stock: body.stock, qty: by, reason: body.reason });
      } else {
        // A retry after a lost answer must not move the goods twice.
        const by = body.kind === "receive" ? body.qty : -body.qty;
        const [saved] = await tx<{ itemId: string; qty: number; reason: string }[]>`
          select item_id, qty, reason from stock_movements where id = ${body.id}`;
        if (saved) {
          if (saved.itemId !== id || saved.qty !== by || saved.reason !== body.reason
            || (body.kind === "receive" && body.cost !== undefined && body.cost !== row.cost)) throw alreadySaved();
          return { ...row, stock: onShelf };
        }
        if (body.kind === "receive") {
          if (body.cost !== undefined) await tx`update items set cost = ${body.cost} where id = ${id}`;
          await move(body.id, req.me.branchId, "receive", by);
          await audit(tx, req.me.id, "stock.receive", id, { name: row.name, qty: by, reason: body.reason, ...(body.cost === undefined ? {} : { cost: body.cost }) });
        } else {
          const [to] = await tx<Branch[]>`select id, name from branches where id = ${body.toBranch} and active and id <> ${req.me.branchId}`;
          if (!to) throw notFound("Branch");
          if (body.qty > onShelf) throw new AppError(409, "not_enough", "There is not that much in stock here");
          await move(body.id, req.me.branchId, "transfer", by);
          await move(randomUUID(), to.id, "transfer", -by);
          await audit(tx, req.me.id, "stock.transfer", id, { name: row.name, qty: by, toBranch: to.name, reason: body.reason });
        }
      }
      return (await tx<Item[]>`select ${columns} from items where id = ${id}`)[0];
    });
    return reply.code(201).send(item);
  });
}
