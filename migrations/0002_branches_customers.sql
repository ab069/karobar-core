-- Branches: staff, shifts, sales and stock each belong to one.
create table branches (
  id         uuid primary key default uuidv7(),
  name       text not null unique check (name <> ''),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
insert into branches (name) values ('Main');
create function main_branch() returns uuid language sql stable as 'select id from branches order by created_at, id limit 1';

-- Products add their own roles, so the list of roles lives in the code.
alter table staff drop constraint staff_role_check;
alter table staff add column branch_id uuid not null default main_branch() references branches (id);
alter table shifts add column branch_id uuid not null default main_branch() references branches (id);
alter table shifts alter column branch_id drop default;

-- Items: services have no stock, and stock is counted per branch.
alter table items add column category text not null default '';
alter table items add column alias text not null default ''; -- another name people search by
alter table items add column track_stock boolean not null default true;
create table stock (
  item_id   uuid not null references items (id),
  branch_id uuid not null references branches (id),
  qty       bigint not null default 0,
  primary key (item_id, branch_id)
);
insert into stock (item_id, branch_id, qty) select id, main_branch(), stock from items;
alter table items drop column stock;

alter table stock_movements add column branch_id uuid not null default main_branch() references branches (id);
alter table stock_movements alter column branch_id drop default;
alter table stock_movements drop constraint stock_movements_kind_check;
alter table stock_movements add constraint stock_movements_kind_check
  check (kind in ('receive', 'adjust', 'sale', 'refund', 'transfer'));
create or replace function apply_stock_movement() returns trigger language plpgsql as $$
begin
  insert into stock (item_id, branch_id, qty) values (new.item_id, new.branch_id, new.qty)
    on conflict (item_id, branch_id) do update set qty = stock.qty + new.qty;
  return null;
end $$;

-- Customers, and what they owe (khata).
create table customers (
  id           uuid primary key,
  name         text not null check (name <> ''),
  phone        text not null default '',
  address      text not null default '',
  note         text not null default '',
  credit_limit bigint not null default 0 check (credit_limit >= 0),
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);
create index on customers (phone) where phone <> '';

alter table sales add column customer_id uuid references customers (id);
alter table sales add column branch_id uuid not null default main_branch() references branches (id);
alter table sales alter column branch_id drop default;
create index on sales (customer_id) where customer_id is not null;
create index on sales (branch_id, at desc);
-- Only cash belongs to a drawer: an invoice or a bank transfer needs none.
alter table sales alter column shift_id drop not null;
alter table sales add column note text not null default ''; -- what the bill was for, such as a table or a room
-- Rooms, fees and other charges that are not in the item list.
alter table sale_lines alter column item_id drop not null;

alter table payments drop constraint payments_method_check;
alter table payments add constraint payments_method_check check (method in ('cash', 'card', 'wallet', 'bank', 'account'));

create table customer_payments (
  id          uuid primary key,
  customer_id uuid not null references customers (id),
  branch_id   uuid not null references branches (id),
  shift_id    uuid references shifts (id),
  staff_id    uuid not null references staff (id),
  method      text not null check (method in ('cash', 'card', 'wallet', 'bank', 'adjust')),
  amount      bigint not null check (amount <> 0), -- lowers what the customer owes; negative raises it
  note        text not null default '',
  at          timestamptz not null default now(),
  check (method <> 'cash' or shift_id is not null),
  check (method <> 'adjust' or note <> '')
);
create index on customer_payments (customer_id, at desc);
create index on customer_payments (shift_id);
create index on customer_payments (at);
create trigger append_only before update or delete or truncate on customer_payments
  for each statement execute function forbid_change();

create function customer_balance(customer uuid) returns bigint language sql stable as $$
  select (coalesce((select sum(p.amount) from sales s join payments p on p.sale_id = s.id
      where s.customer_id = customer and p.method = 'account'), 0)
    - coalesce((select sum(amount) from customer_payments where customer_id = customer), 0))::bigint
$$;

-- Receipt printer on the shop's network.
alter table settings add column printer_host text not null default '';
alter table settings add column printer_dots int not null default 576 check (printer_dots in (384, 576));
