# Karobar core

The shared part of the Karobar business apps: everything a till needs whatever it sells.

- **Sign-in and roles**: owner, manager and cashier, with a PIN each
- **Items and stock**: barcodes, cost and price, goods sold by weight, stock counts
- **Sales**: tax, discounts, split payments, change, receipts
- **Refunds**: whole or part, never more than was paid
- **Cash drawer**: opening float, cash in and out, closing count
- **Reports and an activity log**
- **Screens for all of it**, in English and Urdu

It is a library. To run a shop, use an app built on it, such as [karobar-retail](https://github.com/ab069/karobar-retail).

> **Early version (0.1).** One shop per installation. Not here yet: several branches, credit customers (khata), cloud backup, and direct printing to thermal printers (receipts print through the browser). The Urdu needs a native reader's review.

## Rules the code keeps

- Money is a whole number of paisa, and quantities are whole thousandths. No floating point.
- The browser and the server compute a bill with the same function. The server's answer wins.
- Every sale carries an id made by the till, so pressing the button twice, or retrying after a network drop, charges once.
- Sales, payments and stock movements are never edited. Mistakes are corrected with a refund or a stock count.
- A route that doesn't declare who may call it stops the server from starting.

## Use it

```ts
import { createServer } from "karobar-core/server";

const { app } = await createServer({
  databaseUrl: process.env.DATABASE_URL!,
  secureCookies: true,
  webRoot: "dist/web",
  migrations: { name: "pharmacy", dir: "migrations" }, // your own tables
  routes: (app, sql) => {
    app.get("/api/batches", { config: { permission: "items.read" } }, () => sql`select * from batches`);
  },
});
await app.listen({ port: 3000 });
```

```tsx
import { App, SalesScreen } from "karobar-core/ui";
import "karobar-core/ui/styles.css";

<App product="My shop" pages={[{ id: "sales", label: "Sales", needs: "sales.read", screen: SalesScreen }]} />
```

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
