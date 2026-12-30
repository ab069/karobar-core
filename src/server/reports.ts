import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AUDIT_PAGE, type Report } from "../shared/index.ts";
import { getSettings } from "./catalog.ts";
import type { Db } from "./db.ts";
import { dayRange, inDays } from "./sales.ts";

export function reportRoutes(app: FastifyInstance, sql: Db): void {
  app.get("/api/reports", { config: { permission: "reports.read" } }, async (req): Promise<Report> => {
    const range = dayRange.parse(req.query);
    const { timezone } = await getSettings(sql);
    const picked = sql`with picked as (select * from sales where ${inDays(sql, range, timezone)})`;
    const [[totals], [profit], byMethod, byDay, topItems] = await Promise.all([
      sql<Omit<Report, "profit" | "byMethod" | "byDay" | "topItems">[]>`${picked} select
        count(*) filter (where refund_of is null)::int as sales, count(refund_of)::int as refunds,
        coalesce(sum(subtotal), 0)::bigint as subtotal, coalesce(sum(discount), 0)::bigint as discount,
        coalesce(sum(tax), 0)::bigint as tax, coalesce(sum(total), 0)::bigint as total from picked`,
      sql<{ profit: number }[]>`${picked} select
        coalesce(round(sum(l.total - l.tax - l.unit_cost * l.qty / 1000.0)), 0)::bigint as profit
        from sale_lines l join picked on picked.id = l.sale_id`,
      sql<Report["byMethod"]>`${picked} select method, sum(amount)::bigint as amount
        from payments join picked on picked.id = sale_id group by method order by amount desc`,
      sql<Report["byDay"]>`${picked} select to_char(at at time zone ${timezone}, 'YYYY-MM-DD') as day, sum(total)::bigint as total
        from picked group by 1 order by 1`,
      sql<Report["topItems"]>`${picked} select max(l.name) as name, max(l.unit) as unit, sum(l.qty)::bigint as qty,
        sum(l.total)::bigint as total from sale_lines l join picked on picked.id = l.sale_id
        group by l.item_id having sum(l.total) > 0 order by total desc limit 10`,
    ]);
    return { ...totals!, profit: profit!.profit, byMethod: [...byMethod], byDay: [...byDay], topItems: [...topItems] };
  });

  app.get("/api/audit", { config: { permission: "audit.read" } }, async (req) => {
    const query = dayRange.extend({ action: z.string().max(40).optional(), before: z.coerce.number().int().min(1).optional() }).parse(req.query);
    const { timezone } = await getSettings(sql);
    return sql`select a.id, a.at, f.name as staff_name, a.action, a.entity_id, a.detail
      from (select * from audit_log where ${inDays(sql, query, timezone)}
        ${query.action ? sql`and action = ${query.action}` : sql``} ${query.before ? sql`and id < ${query.before}` : sql``}
        order by id desc limit ${AUDIT_PAGE}) a left join staff f on f.id = a.staff_id order by a.id desc`;
  });
}
