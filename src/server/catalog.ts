import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { can, MAX_QTY, type Item, type Settings } from "../shared/index.ts";
import { audit, type Db } from "./db.ts";
import { alreadySaved, AppError, notFound } from "./errors.ts";

export const MAX_MONEY = 100_000_000_000; // a billion rupees in paisa
export const money = z.int().min(0).max(MAX_MONEY);
export const idParam = z.object({ id: z.uuid() });

const itemFields = {
  name: z.string().trim().min(1).max(120),
  barcode: z.string().trim().max(64).nullable().transform((v) => v || null),
  unit: z.string().trim().min(1).max(12),
  price: money,
  cost: money,
  taxRate: z.int().min(0).max(100_000),
  reorderLevel: z.int().min(0).max(MAX_QTY),
};

export async function getSettings(sql: Db): Promise<Settings> {
  const [row] = await sql<Settings[]>`select shop_name, address, phone, tax_no, receipt_footer, currency, timezone,
    prices_include_tax from settings`;
  return row!;
}

export function catalogRoutes(app: FastifyInstance, sql: Db): void {
  const columns = sql`id, name, barcode, unit, price, cost, tax_rate, reorder_level, stock, active`;

  app.get("/api/settings", { config: { permission: "signed-in" } }, () => getSettings(sql));

  app.put("/api/settings", { config: { permission: "settings.write" } }, async (req) => {
    const text = (max: number) => z.string().trim().max(max);
    const zones = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
    const body = z.object({
      shopName: text(80).min(1), address: text(200), phone: text(40), taxNo: text(40), receiptFooter: text(200),
      currency: z.string().regex(/^[A-Z]{3}$/),
      timezone: z.string().refine((v) => zones.has(v), "Unknown time zone"),
      pricesIncludeTax: z.boolean(),
    }).parse(req.body);
    await sql.begin(async (tx) => {
      await tx`update settings set ${tx(body)}`;
      await audit(tx, req.me.id, "settings.update", null, body);
    });
    return body satisfies Settings;
  });

  // shortcut: sends the whole catalogue so search and scanning are instant, page it past about 10,000 items
  app.get("/api/items", { config: { permission: "items.read" } }, async (req) => {
    const { all } = z.object({ all: z.literal("1").optional() }).parse(req.query);
    const items = await sql<Item[]>`select ${columns} from items ${all ? sql`` : sql`where active`} order by name`;
    return can(req.me.role, "items.cost") ? items : items.map((item) => ({ ...item, cost: undefined }));
  });

  app.post("/api/items", { config: { permission: "items.write" } }, async (req, reply) => {
    const body = z.object({ id: z.uuid().optional(), ...itemFields, stock: z.int().min(0).max(MAX_QTY).default(0) }).parse(req.body);
    const { stock, ...fields } = body;
    const item = await sql.begin(async (tx) => {
      const [created] = await tx<{ id: string }[]>`insert into items ${tx(fields)} on conflict (id) do nothing returning id`;
      if (!created) throw alreadySaved();
      if (stock > 0) {
        await tx`insert into stock_movements (item_id, kind, qty, reason, staff_id)
          values (${created.id}, 'receive', ${stock}, 'Opening stock', ${req.me.id})`;
      }
      await audit(tx, req.me.id, "item.create", created.id, body);
      return (await tx`select ${columns} from items where id = ${created.id}`)[0];
    });
    return reply.code(201).send(item);
  });

  app.patch("/api/items/:id", { config: { permission: "items.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ ...itemFields, active: z.boolean() }).partial()
      .refine((b) => Object.keys(b).length > 0, "Nothing to change").parse(req.body);
    return sql.begin(async (tx) => {
      const [before] = await tx<Item[]>`select ${columns} from items where id = ${id} for update`;
      if (!before) throw notFound("Item");
      const [after] = await tx`update items set ${tx(body)} where id = ${id} returning ${columns}`;
      const was = Object.fromEntries(Object.keys(body).map((k) => [k, before[k as keyof Item]]));
      await audit(tx, req.me.id, "item.update", id, { from: was, to: body });
      return after;
    });
  });

  app.post("/api/items/:id/stock", { config: { permission: "stock.write" } }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("receive"), id: z.uuid(), qty: z.int().min(1).max(MAX_QTY), cost: money.optional(), reason: z.string().trim().max(200).default("") }),
      // A stock count: say what is on the shelf, and the difference is recorded.
      z.object({ kind: z.literal("count"), stock: z.int().min(0).max(MAX_QTY), reason: z.string().trim().min(1, "Give a reason").max(200) }),
    ]).parse(req.body);
    const item = await sql.begin(async (tx) => {
      const [row] = await tx<Item[]>`select ${columns} from items where id = ${id} for update`;
      if (!row) throw notFound("Item");
      if (body.kind === "receive") {
        // A retry after a lost answer must not add the goods twice.
        const [saved] = await tx<{ itemId: string; qty: number; reason: string }[]>`
          select item_id, qty, reason from stock_movements where id = ${body.id}`;
        if (saved) {
          if (saved.itemId !== id || saved.qty !== body.qty || saved.reason !== body.reason
            || (body.cost !== undefined && body.cost !== row.cost)) throw alreadySaved();
          return row;
        }
      }
      const qty = body.kind === "receive" ? body.qty : body.stock - row.stock;
      if (qty === 0) throw new AppError(409, "no_change", "The count matches the stock already recorded");
      if (body.kind === "receive" && body.cost !== undefined) await tx`update items set cost = ${body.cost} where id = ${id}`;
      await tx`insert into stock_movements (id, item_id, kind, qty, reason, staff_id)
        values (${body.kind === "receive" ? body.id : randomUUID()}, ${id}, ${body.kind === "receive" ? "receive" : "adjust"}, ${qty}, ${body.reason}, ${req.me.id})`;
      await audit(tx, req.me.id, `stock.${body.kind}`, id, { ...body, qty });
      return (await tx`select ${columns} from items where id = ${id}`)[0];
    });
    return reply.code(201).send(item);
  });
}
