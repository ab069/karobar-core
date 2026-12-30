import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  can, discountNeedsManager, MAX_QTY, paymentMethods, priceCart, QTY, refundShare,
  type Me, type Payment, type PaymentMethod, type Sale, type SaleLine, type SaleSummary,
} from "../shared/index.ts";
import { dayRange, getSettings, idParam, inDays, MAX_MONEY, money, visibleBranch } from "./common.ts";
import { lockCustomer, mustReach, type CustomerReach } from "./customers.ts";
import { audit, type Db, type Tx } from "./db.ts";
import { AppError, notFound } from "./errors.ts";
import { openShift } from "./shifts.ts";

const summary = (sql: Db | Tx) => sql`s.id, s.number, s.at, f.name as staff_name, s.refund_of, s.reason, s.note,
  s.subtotal, s.discount, s.tax, s.total, s.customer_id, c.name as customer_name, b.name as branch_name`;
const joined = (sql: Db | Tx) => sql`sales s join staff f on f.id = s.staff_id join branches b on b.id = s.branch_id
  left join customers c on c.id = s.customer_id`;

export async function getSale(sql: Db | Tx, id: string): Promise<Sale | undefined> {
  const [sale] = await sql<SaleSummary[]>`select ${summary(sql)} from ${joined(sql)} where s.id = ${id}`;
  if (!sale) return undefined;
  const lines = await sql<SaleLine[]>`
    select l.id, l.item_id, l.name, l.unit, l.qty, l.unit_price, l.tax_rate, l.subtotal, l.discount, l.tax, l.total,
      coalesce((select -sum(r.qty) from sale_lines r where r.refund_of_line = l.id), 0)::bigint as returned
    from sale_lines l where l.sale_id = ${id} order by l.position`;
  const payments = await sql<Payment[]>`
    select method, amount, tendered, reference from payments where sale_id = ${id} order by method`;
  return { ...sale, lines: [...lines], payments: [...payments] };
}

/** The sale already recorded under this id, if this is a retry of the same request. */
async function replay(sql: Db | Tx, id: string, requestHash: Buffer): Promise<Sale | undefined> {
  const [row] = await sql<{ requestHash: Buffer }[]>`select request_hash from sales where id = ${id}`;
  if (!row) return undefined;
  if (!requestHash.equals(row.requestHash)) throw new AppError(409, "id_reused", "This sale id was used for a different sale");
  return getSale(sql, id);
}
const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest();

export const paymentInput = z.array(z.object({
  method: z.enum(paymentMethods), tendered: money.min(1), reference: z.string().trim().max(80).default(""),
})).max(paymentMethods.length)
  .refine((all) => new Set(all.map((p) => p.method)).size === all.length, "Use each payment method once");

/** The parts of a bill the browser sends. A product adds what is being billed. */
export const billInput = {
  id: z.uuid(), discount: money.default(0), expectedTotal: money, payments: paymentInput, customerId: z.uuid().nullable().default(null),
};

export interface ChargeLine {
  /** Takes its name, unit, price, cost and tax from the item, unless given here. */
  itemId?: string;
  qty: number;
  name?: string;
  unit?: string;
  price?: number;
  taxRate?: number;
}
export interface Charge {
  /** Made by the browser, so a retry can never charge twice. */
  id: string;
  /** Work these out on the server. Never pass on a price the browser sent. */
  lines: ChargeLine[];
  /**
   * What this bill settles, such as an order's id and the lines being paid. A retry has to match it,
   * so one payment can't be sent again to settle something else. Null for a plain sale of goods.
   */
  settles: unknown;
  discount: number;
  expectedTotal: number;
  payments: { method: PaymentMethod; tendered: number; reference: string }[];
  customerId?: string | null;
  /** What the bill was for, such as "Table 4". Printed on the receipt. */
  note?: string;
}

/**
 * Records a sale: prices it, checks the payments, moves stock and writes the
 * receipt. Everything any product bills goes through here. `isNew` is false
 * when this is a retry and the sale was already recorded.
 */
export async function charge(tx: Tx, me: Me, input: Charge): Promise<{ sale: Sale; isNew: boolean }> {
  const { pricesIncludeTax } = await getSettings(tx);
  const requestHash = hashOf([me.id, input.id, input.lines.map((l) => [l.itemId ?? l.name, l.qty]), input.discount,
    input.expectedTotal, input.payments, input.customerId ?? null, input.settles]);
  const earlier = await replay(tx, input.id, requestHash);
  if (earlier) return { sale: earlier, isNew: false };
  if (input.lines.length === 0) throw new AppError(422, "empty", "There is nothing to charge for");

  const shiftId = await openShift(tx, me.id, input.payments.some((p) => p.method === "cash"));
  // Always lock items in the same order, so two tills selling the same things can't deadlock.
  // "no key", because a refund's lines only need the item to exist and arrive in any order.
  const ids = [...new Set(input.lines.flatMap((l) => l.itemId ?? []))];
  const rows = await tx<{ id: string; name: string; unit: string; price: number; cost: number; taxRate: number; trackStock: boolean; active: boolean }[]>`
    select id, name, unit, price, cost, tax_rate, track_stock, active from items
    where id = any(${ids}::uuid[]) order by id for no key update`;
  const customer = input.customerId ? await lockCustomer(tx, input.customerId) : undefined;
  // Look again: the same request may have been waiting for these locks alongside this one, and won.
  const twin = await replay(tx, input.id, requestHash);
  if (twin) return { sale: twin, isNew: false };
  if (customer && !customer.active) throw new AppError(409, "customer_gone", "This customer was removed. Choose another one.");
  const byId = new Map(rows.map((r) => [r.id, r]));
  const cart = input.lines.map((l) => {
    const item = l.itemId ? byId.get(l.itemId) : undefined;
    // What was agreed earlier, such as a dish already eaten, is still owed after the item stops being sold.
    if (l.itemId && !(item?.active || (item && l.price !== undefined))) throw new AppError(409, "item_gone", "An item in this sale is no longer sold");
    if (!item && (l.name === undefined || l.price === undefined)) throw new Error("A line without an item needs a name and a price");
    return {
      itemId: item?.id ?? null, name: l.name ?? item!.name, unit: l.unit ?? item?.unit ?? "", qty: l.qty,
      price: l.price ?? item!.price, cost: item?.cost ?? 0, taxRate: l.taxRate ?? item?.taxRate ?? 0, trackStock: item?.trackStock ?? false,
    };
  });

  // Past this, adding up a report would overflow, and a sale can't be edited afterwards.
  if (cart.some((l) => l.cost > 0 && l.qty > (MAX_MONEY / l.cost) * QTY)) throw new AppError(422, "bad_amount", "This bill is too large. Check the quantities.");
  let priced;
  try {
    priced = priceCart(cart, input.discount, pricesIncludeTax);
  } catch (e) {
    if (e instanceof RangeError) throw new AppError(422, "bad_amount", e.message);
    throw e;
  }
  if (priced.total !== input.expectedTotal) {
    throw new AppError(409, "price_changed", "Prices changed. Check the new total and try again.");
  }
  if (discountNeedsManager(priced.discount, priced.subtotal) && !can(me, "sales.discount")) {
    throw new AppError(403, "discount_limit", "A discount this large needs a manager");
  }

  const notCash = input.payments.filter((p) => p.method !== "cash").reduce((n, p) => n + p.tendered, 0);
  const cash = input.payments.find((p) => p.method === "cash");
  const cashDue = priced.total - notCash;
  if (cashDue < 0) throw new AppError(422, "overpaid", "Card and wallet payments are more than the total");
  if ((cash?.tendered ?? 0) < cashDue) throw new AppError(422, "underpaid", "The payment does not cover the total");
  if (cash && cashDue === 0) throw new AppError(422, "overpaid", "No cash is due");

  const onAccount = input.payments.find((p) => p.method === "account")?.tendered ?? 0;
  if (onAccount > 0 && !customer) throw new AppError(422, "no_customer", "Choose the customer whose account this goes on");
  if (onAccount > 0 && customer!.balance + onAccount > customer!.creditLimit && !can(me, "customers.manage")) {
    throw new AppError(403, "credit_limit", "This is over the customer's credit limit. A manager can allow it.");
  }

  const inserted = await tx`insert into sales (id, request_hash, shift_id, branch_id, staff_id, customer_id, note, subtotal, discount, tax, total)
    values (${input.id}, ${requestHash}, ${shiftId}, ${me.branchId}, ${me.id}, ${input.customerId ?? null}, ${input.note ?? ""},
      ${priced.subtotal}, ${priced.discount}, ${priced.tax}, ${priced.total})
    on conflict (id) do nothing returning id`;
  if (inserted.length === 0) return { sale: (await replay(tx, input.id, requestHash))!, isNew: false };

  await tx`insert into sale_lines ${tx(cart.map((l, i) => ({
    saleId: input.id, position: i, itemId: l.itemId, name: l.name, unit: l.unit, qty: l.qty,
    unitPrice: l.price, unitCost: l.cost, taxRate: l.taxRate, ...priced.lines[i]!,
  })))}`;
  if (input.payments.length > 0) {
    await tx`insert into payments ${tx(input.payments.map((p) => ({
      saleId: input.id, method: p.method, tendered: p.tendered, reference: p.reference,
      amount: p.method === "cash" ? cashDue : p.tendered,
    })))}`;
  }
  // In item order, like refunds, so the two can't deadlock on the stock rows.
  const goods = cart.filter((l) => l.trackStock).toSorted((a, b) => (a.itemId! < b.itemId! ? -1 : 1));
  if (goods.length > 0) {
    await tx`insert into stock_movements ${tx(goods.map((l) => ({
      itemId: l.itemId, branchId: me.branchId, kind: "sale", qty: -l.qty, saleId: input.id, staffId: me.id,
    })))}`;
  }
  if (priced.discount > 0) await audit(tx, me.id, "sale.discount", input.id, { discount: priced.discount });
  return { sale: (await getSale(tx, input.id))!, isNew: true };
}

/** Runs inside the transaction of every new sale or refund made at the till. Throw an AppError to stop it. */
export type OnSale = (tx: Tx, sale: Sale, context: { me: Me; extra: unknown }) => Promise<void>;

export function salesRoutes(app: FastifyInstance, sql: Db, onSale?: OnSale, reach?: CustomerReach): void {
  /** Sales in a branch this person may look after. */
  const inReach = (me: Me) => { const at = visibleBranch(me); return at ? sql`and branch_id = ${at}` : sql``; };

  app.post("/api/sales", { config: { permission: "sales.create" } }, async (req, reply) => {
    const { extra, ...body } = z.object({
      ...billInput,
      lines: z.array(z.object({ itemId: z.uuid(), qty: z.int().min(1).max(MAX_QTY) })).min(1).max(500),
      extra: z.unknown().optional(),
    }).parse(req.body);
    const sale = await sql.begin(async (tx) => {
      if (body.customerId) await mustReach(tx, req.me, body.customerId, reach);
      const done = await charge(tx, req.me, { ...body, settles: extra ?? null });
      if (done.isNew && onSale) await onSale(tx, done.sale, { me: req.me, extra });
      return done.sale;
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
    const requestHash = hashOf([req.me.id, saleId, body]);

    const refund = await sql.begin(async (tx) => {
      const saved = await replay(tx, body.id, requestHash);
      if (saved) return saved;
      const shiftId = await openShift(tx, req.me.id, body.method === "cash");
      // One refund at a time per sale, so the same goods can't be returned twice.
      const [original] = await tx<{ refundOf: string | null; customerId: string | null }[]>`
        select refund_of, customer_id from sales where id = ${saleId} ${inReach(req.me)} for update`;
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

      if (body.method === "account") {
        if (!original.customerId) throw new AppError(422, "no_customer", "This sale has no customer account to refund to");
        await lockCustomer(tx, original.customerId);
      } else {
        // Hand back no more money than came in: goods sold on account go back to the account.
        const [paid] = await tx<{ n: number }[]>`select coalesce(sum(p.amount), 0)::bigint as n from payments p join sales s on s.id = p.sale_id
          where (s.id = ${saleId} or s.refund_of = ${saleId}) and p.method <> 'account'`;
        if (sum("total") > paid!.n) throw new AppError(409, "not_paid", "This was sold on account. Refund it to the customer's account.");
      }

      await tx`insert into sales (id, request_hash, refund_of, shift_id, branch_id, staff_id, customer_id, subtotal, discount, tax, total, reason)
        values (${body.id}, ${requestHash}, ${saleId}, ${shiftId}, ${req.me.branchId}, ${req.me.id}, ${original.customerId},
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
      // Only goods that left the shelf with this sale go back on it. Item order keeps two refunds from deadlocking.
      await tx`insert into stock_movements (item_id, branch_id, kind, qty, sale_id, reason, staff_id)
        select l.item_id, ${req.me.branchId}, 'refund', -l.qty, ${body.id}, ${body.reason}, ${req.me.id}
        from sale_lines l where l.sale_id = ${body.id}
          and exists (select from stock_movements m where m.sale_id = ${saleId} and m.item_id = l.item_id) order by l.item_id`;
      await audit(tx, req.me.id, "sale.refund", saleId, { refundId: body.id, total: sum("total"), reason: body.reason });
      const refunded = (await getSale(tx, body.id))!;
      if (onSale) await onSale(tx, refunded, { me: req.me, extra: null });
      return refunded;
    });
    return reply.code(201).send(refund);
  });

  app.get("/api/sales", { config: { permission: "sales.read" } }, async (req) => {
    const { branch, ...range } = dayRange.extend({ branch: z.uuid().optional() }).parse(req.query);
    const { timezone } = await getSettings(sql);
    const at = visibleBranch(req.me, branch);
    // shortcut: newest 500 only, add paging when a shop passes 500 sales in the range it looks at
    return sql<SaleSummary[]>`select ${summary(sql)} from ${joined(sql)}
      where ${inDays(sql, range, timezone, "s.at")} ${at ? sql`and s.branch_id = ${at}` : sql``}
        ${can(req.me, "sales.readAll") ? sql`` : sql`and s.staff_id = ${req.me.id}`} order by s.number desc limit 500`;
  });

  app.get("/api/sales/:id", { config: { permission: "sales.read" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const [row] = await sql<{ staffId: string }[]>`select staff_id from sales where id = ${id} ${inReach(req.me)}`;
    if (!row || (row.staffId !== req.me.id && !can(req.me, "sales.readAll"))) throw notFound("Sale");
    return getSale(sql, id);
  });
}
