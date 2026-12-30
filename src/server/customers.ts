import type { FastifyInstance } from "fastify";
import type { Fragment } from "postgres";
import { z } from "zod";
import { can, type Customer, type CustomerEntry, type Me } from "../shared/index.ts";
import { idParam, money } from "./common.ts";
import { audit, type Db, type Tx } from "./db.ts";
import { alreadySaved, AppError, notFound } from "./errors.ts";
import { openShift } from "./shifts.ts";

const columns = (sql: Db | Tx) => sql`id, name, phone, address, note, credit_limit, active, customer_balance(id) as balance`;

/** A condition on `customers.id`: which customers this person may see, change and sell to. Without one, every branch shares them all. */
export type CustomerReach = (sql: Db | Tx, me: Me) => Fragment;

/** Answers "not found" for a customer this person may not reach. */
export async function mustReach(sql: Db | Tx, me: Me, id: string, reach?: CustomerReach): Promise<void> {
  if (!reach) return;
  const [found] = await sql`select 1 from customers where id = ${id} and (${reach(sql, me)})`;
  if (!found) throw notFound("Customer");
}

/** Reads a customer and holds their balance still until the transaction ends. */
export async function lockCustomer(tx: Tx, id: string): Promise<Customer> {
  await tx`select 1 from customers where id = ${id} for no key update`;
  // A second look, because the balance above could be from before the lock was ours.
  const [customer] = await tx<Customer[]>`select ${columns(tx)} from customers where id = ${id}`;
  if (!customer) throw notFound("Customer");
  return customer;
}

export interface CustomerPayment {
  /** Made by the browser, so a retry can't record the money twice. */
  id: string;
  customerId: string;
  method: "cash" | "card" | "wallet" | "bank" | "adjust";
  /** Lowers what they owe. A negative amount pays money back out of their advance. */
  amount: number;
  note: string;
}

/** Records money a customer pays towards what they owe, or in advance. */
export async function takePayment(tx: Tx, me: Me, input: CustomerPayment): Promise<Customer> {
  // A retry only needs its answer, even if the drawer has been closed since.
  const [again] = await tx`select 1 from customer_payments where id = ${input.id}`;
  const shiftId = input.method === "adjust" || again ? null : await openShift(tx, me.id, input.method === "cash");
  const customer = await lockCustomer(tx, input.customerId);
  const [saved] = await tx<CustomerPayment[]>`select id, customer_id, method, amount, note from customer_payments where id = ${input.id}`;
  if (saved) {
    if ((["customerId", "method", "amount", "note"] as const).some((k) => saved[k] !== input[k])) throw alreadySaved();
    return customer;
  }
  if ((input.method === "adjust" || input.amount < 0) && !can(me, "customers.manage")) {
    throw new AppError(403, "forbidden", "Your role does not allow this");
  }
  // Credit on an account that no list shows would be lost.
  if (!customer.active && input.amount > Math.max(0, customer.balance)) {
    throw new AppError(409, "customer_removed", "This customer was removed, so their account can't take money in advance");
  }
  if (input.method !== "adjust" && input.amount < 0 && customer.balance > input.amount) {
    throw new AppError(409, "no_advance", "You can only pay back money the customer paid in advance");
  }
  await tx`insert into customer_payments (id, customer_id, branch_id, shift_id, staff_id, method, amount, note)
    values (${input.id}, ${input.customerId}, ${me.branchId}, ${shiftId}, ${me.id}, ${input.method}, ${input.amount}, ${input.note})`;
  await audit(tx, me.id, input.method === "adjust" ? "customer.adjust" : "customer.payment", input.customerId,
    { name: customer.name, amount: input.amount, reason: input.note });
  return { ...customer, balance: customer.balance - input.amount };
}

export function customerRoutes(app: FastifyInstance, sql: Db, reach?: CustomerReach): void {
  const text = (max: number) => z.string().trim().max(max);
  const fields = { name: text(120).min(1), phone: text(40), address: text(200), note: text(500), creditLimit: money };

  app.get("/api/customers", { config: { permission: "customers.read" } }, async (req) => {
    const query = z.object({ q: text(80).default(""), owing: z.literal("1").optional() }).parse(req.query);
    const like = `%${query.q.replace(/[\\%_]/g, "\\$&")}%`;
    return sql<Customer[]>`select * from (select ${columns(sql)} from customers where active and (name ilike ${like} or phone ilike ${like}) ${reach ? sql`and (${reach(sql, req.me)})` : sql``}) c
      ${query.owing ? sql`where balance > 0 order by balance desc` : sql`order by name`} limit 100`;
  });

  app.post("/api/customers", { config: { permission: "customers.write" } }, async (req, reply) => {
    const body = z.object({ id: z.uuid(), ...fields, phone: fields.phone.default(""), address: fields.address.default(""),
      note: fields.note.default(""), creditLimit: money.default(0) }).parse(req.body);
    if (body.creditLimit > 0 && !can(req.me, "customers.manage")) throw new AppError(403, "forbidden", "Only a manager can give credit");
    const customer = await sql.begin(async (tx) => {
      const [created] = await tx`insert into customers ${tx(body)} on conflict (id) do nothing returning id`;
      if (!created) throw alreadySaved();
      await audit(tx, req.me.id, "customer.create", body.id, { name: body.name, creditLimit: body.creditLimit });
      return (await tx<Customer[]>`select ${columns(tx)} from customers where id = ${body.id}`)[0];
    });
    return reply.code(201).send(customer);
  });

  app.patch("/api/customers/:id", { config: { permission: "customers.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ ...fields, active: z.boolean() }).partial()
      .refine((b) => Object.keys(b).length > 0, "Nothing to change").parse(req.body);
    return sql.begin(async (tx) => {
      await mustReach(tx, req.me, id, reach);
      const before = await lockCustomer(tx, id);
      const changed = Object.keys(body).filter((k) => before[k as keyof Customer] !== body[k as keyof typeof body]);
      if (changed.some((k) => k === "creditLimit" || k === "active") && !can(req.me, "customers.manage")) {
        throw new AppError(403, "forbidden", "Only a manager can change credit or remove a customer");
      }
      if (body.active === false && before.balance !== 0) throw new AppError(409, "has_balance", "Settle this account before removing the customer");
      const [after] = await tx<Customer[]>`update customers set ${tx(body)} where id = ${id} returning ${columns(tx)}`;
      const pick = (from: object) => Object.fromEntries(Object.entries(from).filter(([k]) => changed.includes(k)));
      if (changed.length > 0) await audit(tx, req.me.id, "customer.update", id, { from: { ...pick(before) }, to: pick(body) });
      return after;
    });
  });

  app.get("/api/customers/:id", { config: { permission: "customers.read" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    await mustReach(sql, req.me, id, reach);
    const [customer] = await sql<Customer[]>`select ${columns(sql)} from customers where id = ${id}`;
    if (!customer) throw notFound("Customer");
    // shortcut: newest 200 entries, add paging when statements get longer than that
    const entries = await sql<CustomerEntry[]>`
      select e.*, f.name as staff_name from (
        select s.id, s.at, s.staff_id, 'sale' as kind, p.amount, coalesce(s.reason, '') as note, s.id as sale_id, s.number, p.method
          from sales s join payments p on p.sale_id = s.id where s.customer_id = ${id} and p.method = 'account'
        union all
        select id, at, staff_id, case method when 'adjust' then 'adjust' else 'payment' end, -amount, note, null, null, method
          from customer_payments where customer_id = ${id}
      ) e join staff f on f.id = e.staff_id order by e.at desc, e.id desc limit 200`;
    return { customer, entries };
  });

  app.post("/api/customers/:id/payments", { config: { permission: "customers.write" } }, async (req, reply) => {
    const { id: customerId } = idParam.parse(req.params);
    const body = z.object({
      id: z.uuid(), method: z.enum(["cash", "card", "wallet", "bank", "adjust"]),
      amount: z.int().min(-money.maxValue!).max(money.maxValue!).refine((n) => n !== 0, "Enter an amount"), note: text(200).default(""),
    }).refine((b) => b.method !== "adjust" || b.note !== "", "Give a reason").parse(req.body);
    await mustReach(sql, req.me, customerId, reach);
    return reply.code(201).send(await sql.begin((tx) => takePayment(tx, req.me, { ...body, customerId })));
  });
}
