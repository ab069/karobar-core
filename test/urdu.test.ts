import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { paymentMethods } from "../src/shared/index.ts";
import { missingUrdu } from "../src/testing/index.ts";
import { english, urdu } from "../src/ui/phrases.ts";

const screens = ["app", "checkout", "customers", "items", "kit", "print", "screens", "till"]
  .map((f) => `src/ui/${f}.ts${f === "print" ? "" : "x"}`);

it("has Urdu for every phrase on screen", () => {
  const server = ["auth", "catalog", "customers", "errors", "index", "printing", "sales", "shifts"].map((f) => `src/server/${f}.ts`);
  expect(missingUrdu([...screens, ...server], {})).toEqual([]);
  expect([...paymentMethods, "owner", "manager", "cashier"].filter((p) => !urdu[p])).toEqual([]);
});

it("names every action the server logs, in both languages", () => {
  const server = ["auth", "catalog", "customers", "sales", "shifts"].map((f) => readFileSync(`src/server/${f}.ts`, "utf8")).join("\n");
  const actions = [...server.matchAll(/audit\([\w.]+, [^,]+, "([a-z.]+)"/g)].map((m) => m[1]!);
  actions.push("customer.adjust", "customer.payment", "cash.in", "cash.out");
  expect(actions.length).toBeGreaterThan(12);
  for (const action of actions) expect([english[action], urdu[action]], action).not.toContain(undefined);
});

it("keeps the same blanks to fill in both languages", () => {
  const blanks = (text: string) => (text.match(/\{\w+\}/g) ?? []).toSorted();
  for (const [english, translated] of Object.entries(urdu)) expect(blanks(translated), english).toEqual(blanks(english));
});
