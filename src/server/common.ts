import { z } from "zod";
import { can, type Me, type Settings } from "../shared/index.ts";
import type { Db, Tx } from "./db.ts";

export const MAX_MONEY = 100_000_000_000; // a billion rupees in paisa
/** An amount of money from the browser: whole paisa, zero or more. */
export const money = z.int().min(0).max(MAX_MONEY);
export const idParam = z.object({ id: z.uuid() });
export const dayRange = z.object({ from: z.iso.date(), to: z.iso.date() });

/** Limits a query to whole days in the shop's own time zone. `column` must be a name from the code, never from a request. */
export const inDays = (sql: Db | Tx, range: { from: string; to: string }, timezone: string, column = "at") => sql`
  ${sql(column)} >= ${range.from}::date::timestamp at time zone ${timezone}
  and ${sql(column)} < (${range.to}::date + 1)::timestamp at time zone ${timezone}`;

/** The branch to limit a list to: the one asked for if the caller may see every branch, otherwise their own. */
export const visibleBranch = (me: Me, asked?: string) => (can(me, "branches.all") ? asked : me.branchId);

export async function getSettings(sql: Db | Tx): Promise<Settings> {
  const [row] = await sql<Settings[]>`select shop_name, address, phone, tax_no, receipt_footer, currency, timezone,
    prices_include_tax, printer_host, printer_dots from settings`;
  return row!;
}
