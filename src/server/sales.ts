import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  can, discountNeedsManager, MAX_QTY, paymentMethods, priceCart, refundShare,
  type Item, type Payment, type Sale, type SaleLine, type SaleSummary, type Shift,
} from "../shared/index.ts";
import { idParam, getSettings, money } from "./catalog.ts";
import { audit, type Db, type Tx } from "./db.ts";
import { alreadySaved, AppError, notFound } from "./errors.ts";

export const dayRange = z.object({ from: z.iso.date(), to: z.iso.date() });

/** Limits a query to whole days in the shop's own time zone. */
export const inDays = (sql: Db | Tx, range: z.infer<typeof dayRange>, timezone: string) => sql`
  at >= ${range.from}::date::timestamp at time zone ${timezone}
  and at < (${range.to}::date + 1)::timestamp at time zone ${timezone}`;

export async function getSale(sql: Db | Tx, id: string): Promise<Sale | undefined> {
  const [sale] = await sql<SaleSummary[]>`
    select s.id, s.number, s.at, f.name as staff_name, s.refund_of, s.reason, s.subtotal, s.discount, s.tax, s.total
    from sales s join staff f on f.id = s.staff_id where s.id = ${id}`;
  if (!sale) return undefined;
  const lines = await sql<SaleLine[]>`
    select l.id, l.item_id, l.name, l.unit, l.qty, l.unit_price, l.tax_rate, l.subtotal, l.discount, l.tax, l.total,
      coalesce((select -sum(r.qty) from sale_lines r where r.refund_of_line = l.id), 0)::bigint as returned
    from sale_lines l where l.sale_id = ${id} order by l.position`;
  const payments = await sql<Payment[]>`
    select method, amount, tendered, reference from payments where sale_id = ${id} order by method`;
  return { ...sale, lines: [...lines], payments: [...payments] };
}

/** Finds the caller's open shift and keeps it from closing until the transaction ends. */
async function openShift(tx: Tx, staffId: string): Promise<string> {
  const [shift] = await tx<{ id: string }[]>`
    select id from shifts where staff_id = ${staffId} and closed_at is null for share`;
  if (!shift) throw new AppError(409, "no_shift", "Open your cash drawer first");
  return shift.id;
}

/** The sale already recorded under this id, if this is a retry of the same request. */
async function replay(sql: Db | Tx, id: string, requestHash: Buffer): Promise<Sale | undefined> {
  const [row] = await sql<{ requestHash: Buffer }[]>`select request_hash from sales where id = ${id}`;
  if (!row) return undefined;
  if (!requestHash.equals(row.requestHash)) throw new AppError(409, "id_reused", "This sale id was used for a different sale");
  return getSale(sql, id);
}

export function salesRoutes(app: FastifyInstance, sql: Db): void {
  app.post("/api/sales", { config: { permission: "sales.create" } }, async (req, reply) => {
    const body = z.object({
      id: z.uuid(),
      lines: z.array(z.object({ itemId: z.uuid(), qty: z.int().min(1).max(MAX_QTY) })).min(1).max(500),
      discount: money.default(0),
      expectedTotal: money,
      payments: z.array(z.object({
        method: z.enum(paymentMethods), tendered: money.min(1), reference: z.string().trim().max(80).default(""),
      })).max(paymentMethods.length),
    }).refine((b) => new Set(b.payments.map((p) => p.method)).size === b.payments.length, "Use each payment method once")
      .parse(req.body);
    const requestHash = createHash("sha256").update(JSON.stringify([req.me.id, body])).digest();
    const { pricesIncludeTax } = await getSettings(sql);

    const earlier = await replay(sql, body.id, requestHash);
    if (earlier) return earlier;

    const sale = await sql.begin(async (tx) => {
      const shiftId = await openShift(tx, req.me.id);
      // Always lock items in the same order, so two tills selling the same things can't deadlock.
      // "no key", because a refund's lines only need the item to exist and arrive in any order.
      const ids = [...new Set(body.lines.map((l) => l.itemId))];
      const rows = await tx<(Item & { cost: number })[]>`select id, name, unit, price, cost, tax_rate from items
        where id = any(${ids}::uuid[]) and active order by id for no key update`;
      const byId = new Map(rows.map((r) => [r.id, r]));
      const cart = body.lines.map((l) => {
        const item = byId.get(l.itemId);
        if (!item) throw new AppError(409, "item_gone", "An item in this sale is no longer sold");
        return { item, price: item.price, qty: l.qty, taxRate: item.taxRate };
      });

      let priced;
      try {
        priced = priceCart(cart, body.discount, pricesIncludeTax);
      } catch (e) {
        if (e instanceof RangeError) throw new AppError(422, "bad_amount", e.message);
        throw e;
      }
      if (priced.total !== body.expectedTotal) {
        throw new AppError(409, "price_changed", "Prices changed. Check the new total and try again.");
      }
      if (discountNeedsManager(priced.discount, priced.subtotal) && !can(req.me.role, "sales.discount")) {
        throw new AppError(403, "discount_limit", "A discount this large needs a manager");
      }

      const byCard = body.payments.filter((p) => p.method !== "cash").reduce((n, p) => n + p.tendered, 0);
      const cash = body.payments.find((p) => p.method === "cash");
      const cashDue = priced.total - byCard;
      if (cashDue < 0) throw new AppError(422, "overpaid", "Card and wallet payments are more than the total");
      if ((cash?.tendered ?? 0) < cashDue) throw new AppError(422, "underpaid", "The payment does not cover the total");
      if (cash && cashDue === 0) throw new AppError(422, "overpaid", "No cash is due");

      const inserted = await tx`insert into sales (id, request_hash, shift_id, staff_id, subtotal, discount, tax, total)
        values (${body.id}, ${requestHash}, ${shiftId}, ${req.me.id},
          ${priced.subtotal}, ${priced.discount}, ${priced.tax}, ${priced.total})
        on conflict (id) do nothing returning id`;
      if (inserted.length === 0) return replay(tx, body.id, requestHash);

      await tx`insert into sale_lines ${tx(cart.map(({ item, qty }, i) => ({
        saleId: body.id, position: i, itemId: item.id, name: item.name, unit: item.unit, qty,
        unitPrice: item.price, unitCost: item.cost, taxRate: item.taxRate, ...priced.lines[i]!,
      })))}`;
      if (body.payments.length > 0) {
        await tx`insert into payments ${tx(body.payments.map((p) => ({
          saleId: body.id, method: p.method, tendered: p.tendered, reference: p.reference,
          amount: p.method === "cash" ? cashDue : p.tendered,
        })))}`;
      }
      await tx`insert into stock_movements ${tx(cart.map(({ item, qty }) => ({
        itemId: item.id, kind: "sale", qty: -qty, saleId: body.id, staffId: req.me.id,
      })))}`;
      if (priced.discount > 0) await audit(tx, req.me.id, "sale.discount", body.id, { discount: priced.discount });
      return getSale(tx, body.id);
    });
    return reply.code(201).send(sale);
  });

  app.post("/api/sales/:id/refund", { config: { permission: "sales.refund" } }, async (req, reply) => {
    const { id: saleId } = idParam.parse(req.params);
    const body = z.object({
      id: z.uuid(),
      lines: z.array(z.object({ lineId: z.uuid(), qty: z.int().min(1).max(MAX_QTY) })).min(1).max(500),
      method: z.enum(paymentMethods),
      reason: z.string().trim().min(1, "Give a reason").max(200),
    }).refine((b) => new Set(b.lines.map((l) => l.lineId)).size === b.lines.length, "List each line once").parse(req.body);
    const requestHash = createHash("sha256").update(JSON.stringify([req.me.id, saleId, body])).digest();

    const refund = await sql.begin(async (tx) => {
      const shiftId = await openShift(tx, req.me.id);
      // One refund at a time per sale, so the same goods can't be returned twice.
      const [original] = await tx<{ refundOf: string | null }[]>`select refund_of from sales where id = ${saleId} for update`;
      if (!original) throw notFound("Sale");
      if (original.refundOf) throw new AppError(409, "is_refund", "A refund cannot be refunded");
      const earlier = await replay(tx, body.id, requestHash);
      if (earlier) return earlier;

      const sold = new Map((await getSale(tx, saleId))!.lines.map((l) => [l.id, l]));
      const lines = body.lines.map(({ lineId, qty }) => {
        const line = sold.get(lineId);
        if (!line) throw notFound("Sale line");
        if (line.returned + qty > line.qty) throw new AppError(409, "over_refund", `${line.name}: more than was sold`);
        const share = (paid: number) => refundShare(paid, line.qty, line.returned, qty);
        const [subtotal, tax, total] = [share(line.subtotal), share(line.tax), share(line.total)];
        const taxOnTop = line.total === line.subtotal - line.discount ? 0 : tax;
        return { line, qty, subtotal, tax, total, discount: subtotal + taxOnTop - total };
      });
      const sum = (key: "subtotal" | "discount" | "tax" | "total") => lines.reduce((n, l) => n + l[key], 0);

      await tx`insert into sales (id, request_hash, refund_of, shift_id, staff_id, subtotal, discount, tax, total, reason)
        values (${body.id}, ${requestHash}, ${saleId}, ${shiftId}, ${req.me.id},
          ${-sum("subtotal")}, ${-sum("discount")}, ${-sum("tax")}, ${-sum("total")}, ${body.reason})`;
      for (const [position, l] of lines.entries()) {
        await tx`insert into sale_lines (sale_id, position, item_id, refund_of_line, name, unit, qty, unit_price, unit_cost,
            tax_rate, subtotal, discount, tax, total)
          select ${body.id}, ${position}, item_id, id, name, unit, ${-l.qty}, unit_price, unit_cost,
            tax_rate, ${-l.subtotal}, ${-l.discount}, ${-l.tax}, ${-l.total}
          from sale_lines where id = ${l.line.id}`;
      }
      if (sum("total") > 0) {
        await tx`insert into payments (sale_id, method, amount, tendered)
          values (${body.id}, ${body.method}, ${-sum("total")}, ${-sum("total")})`;
      }
      const byItem = lines.toSorted((a, b) => (a.line.itemId < b.line.itemId ? -1 : 1));
      await tx`insert into stock_movements ${tx(byItem.map((l) => ({
        itemId: l.line.itemId, kind: "refund", qty: l.qty, saleId: body.id, reason: body.reason, staffId: req.me.id,
      })))}`;
      await audit(tx, req.me.id, "sale.refund", saleId, { refundId: body.id, total: sum("total"), reason: body.reason });
      return getSale(tx, body.id);
    });
    return reply.code(201).send(refund);
  });

  app.get("/api/sales", { config: { permission: "sales.read" } }, async (req) => {
    const range = dayRange.parse(req.query);
    const { timezone } = await getSettings(sql);
    const own = can(req.me.role, "sales.readAll") ? sql`` : sql`and s.staff_id = ${req.me.id}`;
    // shortcut: newest 500 only, add paging when a shop passes 500 sales in the range it looks at
    return sql<SaleSummary[]>`
      select s.id, s.number, s.at, f.name as staff_name, s.refund_of, s.reason, s.subtotal, s.discount, s.tax, s.total
      from sales s join staff f on f.id = s.staff_id
      where ${inDays(sql, range, timezone)} ${own} order by s.number desc limit 500`;
  });

  app.get("/api/sales/:id", { config: { permission: "sales.read" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const [row] = await sql<{ staffId: string }[]>`select staff_id from sales where id = ${id}`;
    if (!row || (row.staffId !== req.me.id && !can(req.me.role, "sales.readAll"))) throw notFound("Sale");
    return getSale(sql, id);
  });
}

export function shiftRoutes(app: FastifyInstance, sql: Db): void {
  const openShifts = (db: Db | Tx, which: ReturnType<typeof inDays>) => db<Shift[]>`
    select h.id, f.name as staff_name, h.opened_at, h.opening_float, h.closed_at, h.counted, h.expected,
      coalesce((select sum(p.amount) from payments p join sales s on s.id = p.sale_id
        where s.shift_id = h.id and p.method = 'cash'), 0)::bigint as cash_sales,
      coalesce((select sum(amount) from cash_movements where shift_id = h.id), 0)::bigint as cash_moved
    from shifts h join staff f on f.id = h.staff_id
    where ${which} and h.closed_at is null order by h.opened_at`;
  const load = async (db: Db | Tx, staffId: string) => (await openShifts(db, sql`h.staff_id = ${staffId}`))[0] ?? null;

  const close = (which: ReturnType<typeof inDays>, by: string, counted: number) => sql.begin(async (tx) => {
    // Waits for any sale in progress on this shift, then blocks new ones.
    await tx`select id from shifts h where ${which} and h.closed_at is null for update`;
    const [shift] = await openShifts(tx, which);
    if (!shift) throw new AppError(409, "no_shift", "This cash drawer is not open");
    const expected = shift.openingFloat + shift.cashSales + shift.cashMoved;
    const [closed] = await tx<{ closedAt: string }[]>`update shifts set closed_at = now(), counted = ${counted}, expected = ${expected}
      where id = ${shift.id} returning closed_at`;
    await audit(tx, by, "shift.close", shift.id, { name: shift.staffName, counted, expected, difference: counted - expected });
    return { shift: { ...shift, closedAt: closed!.closedAt, counted, expected } };
  });

  // Wrapped, because an empty body is not valid JSON.
  app.get("/api/shift", { config: { permission: "shift.use" } }, async (req) => ({ shift: await load(sql, req.me.id) }));

  app.post("/api/shift/open", { config: { permission: "shift.use" } }, async (req, reply) => {
    const { openingFloat } = z.object({ openingFloat: money }).parse(req.body);
    await sql.begin(async (tx) => {
      const [row] = await tx<{ id: string }[]>`insert into shifts (staff_id, opening_float)
        values (${req.me.id}, ${openingFloat}) on conflict do nothing returning id`;
      if (!row) throw new AppError(409, "shift_open", "Your cash drawer is already open");
      await audit(tx, req.me.id, "shift.open", row.id, { openingFloat });
    });
    return reply.code(201).send({ shift: await load(sql, req.me.id) });
  });

  app.post("/api/shift/cash", { config: { permission: "shift.use" } }, async (req, reply) => {
    const body = z.object({
      id: z.uuid(), direction: z.enum(["in", "out"]), amount: money.min(1), reason: z.string().trim().min(1, "Give a reason").max(200),
    }).parse(req.body);
    await sql.begin(async (tx) => {
      const shiftId = await openShift(tx, req.me.id);
      const amount = body.direction === "in" ? body.amount : -body.amount;
      const added = await tx`insert into cash_movements (id, shift_id, amount, reason, staff_id)
        values (${body.id}, ${shiftId}, ${amount}, ${body.reason}, ${req.me.id}) on conflict (id) do nothing returning id`;
      if (added.length > 0) return audit(tx, req.me.id, `cash.${body.direction}`, body.id, { amount, reason: body.reason });
      const [saved] = await tx<{ shiftId: string; amount: number; reason: string }[]>`
        select shift_id, amount, reason from cash_movements where id = ${body.id}`;
      if (saved!.shiftId !== shiftId || saved!.amount !== amount || saved!.reason !== body.reason) throw alreadySaved();
    });
    return reply.code(201).send({ shift: await load(sql, req.me.id) });
  });

  const counting = z.object({ counted: money });
  app.post("/api/shift/close", { config: { permission: "shift.use" } }, async (req) =>
    close(sql`h.staff_id = ${req.me.id}`, req.me.id, counting.parse(req.body).counted));

  // For a drawer whose owner went home, or was switched off, without closing it.
  app.get("/api/shifts/open", { config: { permission: "shift.closeAny" } }, async (req) =>
    (await openShifts(sql, sql`h.staff_id <> ${req.me.id}`)).map(({ id, staffName, openedAt }) => ({ id, staffName, openedAt })));

  app.post("/api/shifts/:id/close", { config: { permission: "shift.closeAny" } }, async (req) =>
    close(sql`h.id = ${idParam.parse(req.params).id}`, req.me.id, counting.parse(req.body).counted));
}
