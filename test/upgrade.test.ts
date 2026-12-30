import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { expect, it } from "vitest";
import { connect, migrate } from "../src/server/db.ts";

it("brings a shop from version 0.1 across with its stock, sales and staff", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const admin = postgres(url.href, { max: 1 });
  const name = `upgrade_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`create database ${name}`);
  url.pathname = name;
  const sql = connect(url.href);
  await sql.unsafe(await readFile("migrations/0001_core.sql", "utf8"));
  await sql.unsafe(`create table migrations (name text primary key, applied_at timestamptz not null default now());
    insert into migrations (name) values ('core/0001_core.sql');
    insert into staff (code, name, role, secret_hash) values ('owner', 'Ayesha', 'owner', 'x');
    insert into audit_log (staff_id, action) select id, 'staff.create' from staff;
    insert into items (name, price) values ('Tea', 10000);
    insert into shifts (staff_id, opening_float) select id, 0 from staff;
    insert into sales (id, request_hash, shift_id, staff_id, subtotal, discount, tax, total)
      select gen_random_uuid(), '', h.id, h.staff_id, 10000, 0, 0, 10000 from shifts h;
    insert into sale_lines (sale_id, position, item_id, name, unit, qty, unit_price, unit_cost, tax_rate, subtotal, discount, tax, total)
      select s.id, 0, i.id, 'Tea', 'pc', 1000, 10000, 0, 0, 10000, 0, 0, 10000 from sales s, items i;
    insert into payments (sale_id, method, amount, tendered) select id, 'cash', 10000, 10000 from sales;
    insert into stock_movements (item_id, kind, qty, staff_id) select i.id, 'receive', 5000, f.id from items i, staff f;
    insert into stock_movements (item_id, kind, qty, sale_id, staff_id) select i.id, 'sale', -1000, s.id, s.staff_id from items i, sales s;`);

  await migrate(sql);
  await migrate(sql);
  const [row] = await sql`select b.name as branch, k.qty, s.total, f.name as staff,
      (s.branch_id = b.id and h.branch_id = b.id and f.branch_id = b.id and a.branch_id = b.id) as together
    from branches b, stock k, sales s, staff f, shifts h, audit_log a`;
  expect(row).toEqual({ branch: "Main", qty: 4_000, total: 10_000, staff: "Ayesha", together: true });
  await expect(sql`update audit_log set action = 'x'`).rejects.toThrow();
  await sql.end();
  await admin.unsafe(`drop database ${name} with (force)`);
  await admin.end();
});
