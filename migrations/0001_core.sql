-- Money is bigint in minor units (paisa). Quantities are bigint thousandths, so 1.250 kg is 1250.
-- Needs PostgreSQL 18 for the built-in uuidv7().

create table settings (
  id                 int primary key default 1 check (id = 1),
  shop_name          text not null default 'My shop',
  address            text not null default '',
  phone              text not null default '',
  tax_no             text not null default '',
  receipt_footer     text not null default '',
  currency           char(3) not null default 'PKR',
  timezone           text not null default 'Asia/Karachi',
  prices_include_tax boolean not null default true
);
insert into settings default values;

create table staff (
  id          uuid primary key default uuidv7(),
  code        text not null unique check (code = lower(code)),
  name        text not null,
  role        text not null check (role in ('owner', 'manager', 'cashier')),
  secret_hash text not null,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table sessions (
  token_hash bytea primary key,
  staff_id   uuid not null references staff (id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index on sessions (staff_id);

create table login_failures (
  code      text not null,
  failed_at timestamptz not null default now()
);
create index on login_failures (code, failed_at);

create table audit_log (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  staff_id  uuid references staff (id),
  action    text not null,
  entity_id text,
  detail    jsonb not null default '{}'
);
create index on audit_log (at desc);

create table items (
  id            uuid primary key default uuidv7(),
  name          text not null check (name <> ''),
  barcode       text unique check (barcode <> ''),
  unit          text not null default 'pc',
  price         bigint not null check (price >= 0),
  cost          bigint not null default 0 check (cost >= 0),
  tax_rate      int not null default 0 check (tax_rate between 0 and 100000), -- thousandths of a percent
  reorder_level bigint not null default 0 check (reorder_level >= 0),
  stock         bigint not null default 0, -- written only by the stock_movements trigger
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);

create table shifts (
  id            uuid primary key default uuidv7(),
  staff_id      uuid not null references staff (id),
  opened_at     timestamptz not null default now(),
  opening_float bigint not null check (opening_float >= 0),
  closed_at     timestamptz,
  counted       bigint check (counted >= 0),
  expected      bigint,
  check ((closed_at is null) = (counted is null) and (closed_at is null) = (expected is null))
);
create unique index one_open_shift_per_staff on shifts (staff_id) where closed_at is null;

create table cash_movements (
  id       uuid primary key,
  shift_id uuid not null references shifts (id),
  amount   bigint not null check (amount <> 0), -- negative when cash leaves the drawer
  reason   text not null check (reason <> ''),
  staff_id uuid not null references staff (id),
  at       timestamptz not null default now()
);
create index on cash_movements (shift_id);

create table sales (
  id           uuid primary key, -- made by the client, so a retry can never charge twice
  request_hash bytea not null,
  number       bigint generated always as identity unique,
  refund_of    uuid references sales (id),
  shift_id     uuid not null references shifts (id),
  staff_id     uuid not null references staff (id),
  at           timestamptz not null default now(),
  subtotal     bigint not null,
  discount     bigint not null,
  tax          bigint not null,
  total        bigint not null,
  reason       text,
  check (refund_of is null or reason <> '')
);
create index on sales (at desc);
create index on sales (refund_of);
create index on sales (shift_id);

create table sale_lines (
  id               uuid primary key default uuidv7(),
  sale_id          uuid not null references sales (id),
  position         int not null,
  item_id          uuid not null references items (id),
  refund_of_line   uuid references sale_lines (id),
  name             text not null,
  unit             text not null,
  qty              bigint not null check (qty <> 0), -- negative on refunds
  unit_price       bigint not null,
  unit_cost        bigint not null,
  tax_rate         int not null,
  subtotal         bigint not null,
  discount         bigint not null,
  tax              bigint not null,
  total            bigint not null,
  unique (sale_id, position)
);
create index on sale_lines (refund_of_line);
create index on sale_lines (item_id);

create table payments (
  id        uuid primary key default uuidv7(),
  sale_id   uuid not null references sales (id),
  method    text not null check (method in ('cash', 'card', 'wallet')),
  amount    bigint not null, -- what the sale keeps: tendered minus change; negative on refunds
  tendered  bigint not null,
  reference text not null default ''
);
create index on payments (sale_id);

create table stock_movements (
  id        uuid primary key default uuidv7(),
  item_id   uuid not null references items (id),
  kind      text not null check (kind in ('receive', 'adjust', 'sale', 'refund')),
  qty       bigint not null check (qty <> 0),
  sale_id   uuid references sales (id),
  reason    text not null default '',
  staff_id  uuid not null references staff (id),
  at        timestamptz not null default now()
);
create index on stock_movements (item_id, at desc);

create function apply_stock_movement() returns trigger language plpgsql as $$
begin
  update items set stock = stock + new.qty where id = new.item_id;
  return null;
end $$;
create trigger apply_stock_movement after insert on stock_movements
  for each row execute function apply_stock_movement();

-- History is append-only. Mistakes are corrected with a refund or an adjustment, never an edit.
create function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
do $$
declare t text;
begin
  foreach t in array array['audit_log', 'sales', 'sale_lines', 'payments', 'stock_movements', 'cash_movements'] loop
    execute format('create trigger append_only before update or delete or truncate on %I
      for each statement execute function forbid_change()', t);
  end loop;
end $$;
