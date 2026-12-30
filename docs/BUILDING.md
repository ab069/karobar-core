# Building an app on the core

[karobar-restaurant](https://github.com/ab069/karobar-restaurant) is the example to copy. Its files, in the order to read them:

| File | What it holds |
|---|---|
| `migrations/0001_*.sql` | The app's own tables. Never edit one that has shipped; add another. |
| `src/product.ts` | Roles, routes and migrations, used by the server, the owner setup and the tests |
| `src/shared.ts` | Types and sums that both the server and the screens use |
| `src/orders.ts`, `src/setup.ts` | Routes |
| `src/web/` | Screens, `main.tsx` (the page list), a little CSS, and `urdu.ts` |
| `test/` | Every rule about money or access, against a real database |
| `e2e/` | A day's work in a real browser, with accessibility checks |

## Rules

**Money and quantities.** Money is whole paisa (`bigint`), quantities are thousandths, rates are thousandths of a percent. Use `mulDiv` and `priceCart` from `karobar-core/shared`, never `*` and `/`. Work a bill out in one function in `src/shared.ts`, and call it from both sides.

**Billing.** Always through `charge()`. Give it lines the server worked out, never a price from the browser. A line is an item (`itemId`), or a `name` and `price` for things that are not items. Use the core's `<Checkout>` on the screen. To bill to an account, pay with `account` and a `customerId`. Take money towards an account with `takePayment()`. Only cash needs an open drawer. Say what a bill pays for in `settles`, such as `{ order: id, lines: ids }`: it is part of the retry check, and without it one payment could be sent again to settle a second order. A line with its own `price` can still be billed after its item stops being sold.

**Edit forms.** Send only what the person changed: `api("PATCH", path, edited(row, fields))`. A form that sends every field undoes whatever a colleague changed since the screen was opened. When two changes to one record can't both stand, such as the dates of a booking, also send the values the form started from and answer 409 if they are no longer true.

**Customers.** Every branch shares them unless `Product.customers` gives a condition on `customers.id`. Set it when other branches must not see who someone is, because the core's own customer pages and routes would show them.

**Rules in the database.** A trigger can refuse something in plain words with `raise exception '...' using errcode = 'KB409'`. The person sees that sentence, so give it Urdu too. Any other error from the database is hidden from them.

**Retries.** The browser makes the id of anything it creates (`newId()`, never `crypto.randomUUID()`, which is missing over plain http). The server inserts with `on conflict (id) do nothing`. When the id is already there, return the saved row if it matches and `throw alreadySaved()` if it doesn't. Only `POST`s that create need this.

**Two people at once.** Read a row `for update` before deciding anything from it, in the same transaction as the change. Back each rule with the database where it can hold it: a unique index, an exclusion constraint, a `check`. Lock rows in id order.

**Signing out.** `<App signOut={async (go) => …}>` runs before anyone is signed out. Use it to save what is still being typed, ask about the rest, and call `go()` to carry on.

**Who may do what.** Every route names a permission, and `checkAccess` in the tests lists each one with the roles allowed. The owner may do everything. Roles you add get nothing from the core's cashier, so list what they need. Someone who works in one branch must get 404 for another branch's records: filter every query by `me.branchId`, or by `visibleBranch(me)` where the owner may see all. The activity log does this by itself: each entry stays with the branch its author was in at the time.

**Receipt numbers** can skip one: a bill that was refused has used its number up. Sales can't be deleted, so a gap is never a missing sale.

**Input.** Parse every body, query and parameter with zod, with a length or range on each field. Errors are `new AppError(status, "code", "A sentence that says what to do.")`.

**History.** `audit()` anything that could hide a theft or harm a person: cancelling, discounts, changing a price or a record. Records that must not change get the `forbid_change()` trigger.

**Dates.** Whole days are `date` columns and `YYYY-MM-DD` strings. Today is `useWhen().today()` on screen and `(now() at time zone settings.timezone)::date` in SQL, because the shop's day is not the server's.

## Screens

- Reuse the core's parts: `Loaded`, `Dialog`, `Form`, `Field`, `TextArea`, `Select`, `CustomerPicker`, `Shelf`, `Checkout`, `Money`, `DayRange`, and the classes `ledger rows` for tables, `ledger facts` for labelled values, `title`, `actions`, `filters`, `chips`, `tag`, `tag wait`, `tag paid`.
- One look: a shop's register. White ruled paper for records, the red margin line, ink navy, green only for taking money. Add CSS only for a layout the core doesn't have.
- Put what the person does all day on the first page, with its next step one press away.
- `fitsPhone(page)` in the browser tests, signed in as the owner, in both languages.
- Everything works by keyboard and at 44 px touch size, at 390, 1024 and 1280 px wide, right to left.
- Say what happened and what to do next, in short plain sentences. An empty list says how to fill it.
- Every phrase goes through `t("…")` with its Urdu in `urdu.ts`, and so does every sentence the server answers with. Give `missingUrdu` the server files too. Codes such as roles, statuses and activity names get readable English in `labels`. A field in the activity log shows once it has a `detail.<field>` label, or `money.<field>` for an amount.
- `<bdi>` around anything a person typed; `dir="ltr"` with class `num` on numbers, codes and phone numbers.
- After a failed save, the screen must show what the server really has.
