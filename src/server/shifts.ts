import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Me, Shift } from "../shared/index.ts";
import { idParam, money, visibleBranch } from "./common.ts";
import { audit, type Db, type Tx } from "./db.ts";
import { alreadySaved, AppError } from "./errors.ts";

/** Finds the person's open drawer and keeps it from closing until the transaction ends. Cash can't be handled without one. */
export async function openShift(tx: Tx, staffId: string, usesCash = true): Promise<string | null> {
  const [shift] = await tx<{ id: string }[]>`select id from shifts where staff_id = ${staffId} and closed_at is null for share`;
  if (!shift && usesCash) throw new AppError(409, "no_shift", "Open your cash drawer first");
  return shift?.id ?? null;
}

export function shiftRoutes(app: FastifyInstance, sql: Db): void {
  type Which = ReturnType<typeof mine>;
  const mine = (me: Me) => sql`h.staff_id = ${me.id}`;
  /** Drawers in a branch this person may look after. */
  const inReach = (me: Me) => { const at = visibleBranch(me); return at ? sql`and h.branch_id = ${at}` : sql``; };

  const openShifts = (db: Db | Tx, which: Which) => db<Shift[]>`
    select h.id, f.name as staff_name, h.opened_at, h.opening_float, h.closed_at, h.counted, h.expected,
      coalesce((select sum(p.amount) from payments p join sales s on s.id = p.sale_id
        where s.shift_id = h.id and p.method = 'cash'), 0)::bigint as cash_sales,
      coalesce((select sum(amount) from customer_payments where shift_id = h.id and method = 'cash'), 0)::bigint as cash_collected,
      coalesce((select sum(amount) from cash_movements where shift_id = h.id), 0)::bigint as cash_moved
    from shifts h join staff f on f.id = h.staff_id
    where ${which} and h.closed_at is null order by h.opened_at`;
  const load = async (db: Db | Tx, me: Me) => (await openShifts(db, mine(me)))[0] ?? null;

  const close = (which: Which, by: string, counted: number) => sql.begin(async (tx) => {
    // Waits for any sale in progress on this shift, then blocks new ones.
    await tx`select id from shifts h where ${which} and h.closed_at is null for update`;
    const [shift] = await openShifts(tx, which);
    if (!shift) throw new AppError(409, "no_shift", "This cash drawer is not open");
    const expected = shift.openingFloat + shift.cashSales + shift.cashCollected + shift.cashMoved;
    const [closed] = await tx<{ closedAt: string }[]>`update shifts set closed_at = now(), counted = ${counted}, expected = ${expected}
      where id = ${shift.id} returning closed_at`;
    await audit(tx, by, "shift.close", shift.id, { name: shift.staffName, counted, expected, difference: counted - expected });
    return { shift: { ...shift, closedAt: closed!.closedAt, counted, expected } };
  });

  // Wrapped, because an empty body is not valid JSON.
  app.get("/api/shift", { config: { permission: "shift.use" } }, async (req) => ({ shift: await load(sql, req.me) }));

  app.post("/api/shift/open", { config: { permission: "shift.use" } }, async (req, reply) => {
    const { openingFloat } = z.object({ openingFloat: money }).parse(req.body);
    await sql.begin(async (tx) => {
      const [row] = await tx<{ id: string }[]>`insert into shifts (staff_id, branch_id, opening_float)
        select id, branch_id, ${openingFloat} from staff where id = ${req.me.id} on conflict do nothing returning id`;
      if (!row) throw new AppError(409, "shift_open", "Your cash drawer is already open");
      await audit(tx, req.me.id, "shift.open", row.id, { openingFloat });
    });
    return reply.code(201).send({ shift: await load(sql, req.me) });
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
    return reply.code(201).send({ shift: await load(sql, req.me) });
  });

  const counting = z.object({ counted: money });
  app.post("/api/shift/close", { config: { permission: "shift.use" } }, async (req) =>
    close(mine(req.me), req.me.id, counting.parse(req.body).counted));

  // For a drawer whose owner went home, or was switched off, without closing it.
  app.get("/api/shifts/open", { config: { permission: "shift.closeAny" } }, async (req) =>
    (await openShifts(sql, sql`h.staff_id <> ${req.me.id} ${inReach(req.me)}`)).map(({ id, staffName, openedAt }) => ({ id, staffName, openedAt })));

  app.post("/api/shifts/:id/close", { config: { permission: "shift.closeAny" } }, async (req) =>
    close(sql`h.id = ${idParam.parse(req.params).id} ${inReach(req.me)}`, req.me.id, counting.parse(req.body).counted));
}
