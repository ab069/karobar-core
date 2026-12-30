# Karobar core

The shared part of the Karobar business apps: everything a till needs whatever it sells.

- **Sign-in and roles**: owner, manager and cashier, with a PIN each. Apps add their own, such as waiter or doctor.
- **Items and stock**: barcodes, cost and price, goods sold by weight, services, stock counts, import from a spreadsheet
- **Sales**: tax, discounts, split payments, change, receipts
- **Refunds**: whole or part, never more than was paid
- **Customers and khata**: sell on account up to a limit, take payments and advances, see a full statement
- **Branches**: separate stock, staff and drawers, with transfers between them
- **Cash drawer**: opening float, cash in and out, closing count
- **Receipt printing**: straight to a network thermal printer, Urdu included, or through the browser
- **Reports and an activity log**
- **Screens for all of it**, in English and Urdu

It is a library. To run a business, use an app built on it:

| App | For |
|---|---|
| [karobar-retail](https://github.com/ab069/karobar-retail) | A shop: fast till, stock, customers on account |
| [karobar-restaurant](https://github.com/ab069/karobar-restaurant) | Tables, kitchen tickets, takeaway and delivery |
| [karobar-pharmacy](https://github.com/ab069/karobar-pharmacy) | Batches, expiry, recalls and the controlled-medicines register |
| [karobar-hotel](https://github.com/ab069/karobar-hotel) | Bookings, rooms, stays and the final bill |
| [karobar-clinic](https://github.com/ab069/karobar-clinic) | Queue, visits, lab, beds and bills for a clinic or small hospital |
| [karobar-school](https://github.com/ab069/karobar-school) | Admissions, attendance, fees and results |
| [karobar-gym](https://github.com/ab069/karobar-gym) | Memberships, check-in and classes |
| [karobar-invoice](https://github.com/ab069/karobar-invoice) | Quotes, invoices, repeats and statements |
| [karobar-hr](https://github.com/ab069/karobar-hr) | Attendance, leave, advances and payroll |

> **Early version (0.2).** The Urdu needs a native reader's review, and direct printing has been tested against a simulated printer only. Every branch uses the same server, so a branch elsewhere needs a connection to it.

## Rules the code keeps

- Money is a whole number of paisa, and quantities are whole thousandths. No floating point.
- The browser and the server compute a bill with the same function. The server's answer wins.
- Every sale carries an id made by the till, so pressing the button twice, or retrying after a network drop, charges once.
- What a customer owes is added up from their sales and payments. It is never stored, so it can't drift.
- Sales, payments and stock movements are never edited. Mistakes are corrected with a refund or a stock count.
- A route that doesn't declare who may call it stops the server from starting.

## Use it

```ts
import { charge, serve } from "karobar-core/server";

await serve({ // reads DATABASE_URL, PORT and HOST
  webRoot: "dist",
  migrations: { name: "hotel", dir: "migrations" }, // your own tables
  roles: { cashier: ["rooms.read"], housekeeper: ["rooms.read"] },
  routes: (app, sql) => {
    app.get("/api/rooms", { config: { permission: "rooms.read" } }, () => sql`select * from rooms`);
    // To bill for something, work out the lines on the server and pass them to charge().
  },
});
```

```tsx
import { App, SalesScreen } from "karobar-core/ui";
import "karobar-core/ui/styles.css";

<App product="My shop" pages={[{ id: "sales", label: "Sales", needs: "sales.read", screen: SalesScreen }]} />
```

`karobar-core/testing` opens a fresh shop on a real database for your tests, and checks who may call each of your routes.

## Work on it

Needs Node 24. The tests download and run a real PostgreSQL 18, so there is nothing else to install.

```sh
npm install
npm test
npm run lint && npm run typecheck
```

The first test run is slower, because it sets the database up.

## Licence

[AGPL-3.0](LICENSE). You may use, change and sell it. If you let people use a changed version, including over a network, you must offer them its source.
