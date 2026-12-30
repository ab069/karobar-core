import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { paymentMethods, roles } from "../src/shared/index.ts";
import { english, urdu } from "../src/ui/phrases.ts";

const source = ["app", "kit", "screens"].map((f) => readFileSync(`src/ui/${f}.tsx`, "utf8")).join("\n");

it("has Urdu for every phrase on screen", () => {
  const phrases = new Set<string>([...paymentMethods, ...roles]);
  for (const [, call] of source.matchAll(/\bt\(((?:[^()"]|"[^"]*")*)/g)) {
    for (const [, text] of call!.matchAll(/"([^"]+)"/g)) phrases.add(text!);
  }
  for (const [, text] of source.matchAll(/new Error\("([^"]+)"\)/g)) if (!text!.includes("needs a")) phrases.add(text!);
  for (const [, label] of source.matchAll(/label: "([^"]+)"/g)) phrases.add(label!);
  expect(phrases.size).toBeGreaterThan(70);
  expect([...phrases].filter((p) => !urdu[p])).toEqual([]);
});

it("names every action the server logs, in both languages", () => {
  const server = ["auth", "catalog", "sales"].map((f) => readFileSync(`src/server/${f}.ts`, "utf8")).join("\n");
  const actions = [...server.matchAll(/audit\([\w.]+, [^,]+, "([a-z.]+)"/g)].map((m) => m[1]!);
  actions.push("stock.receive", "stock.count", "cash.in", "cash.out");
  expect(actions.length).toBeGreaterThan(12);
  for (const action of actions) expect([english[action], urdu[action]], action).not.toContain(undefined);
});

it("keeps the same blanks to fill in both languages", () => {
  const blanks = (text: string) => (text.match(/\{\w+\}/g) ?? []).toSorted();
  for (const [english, translated] of Object.entries(urdu)) expect(blanks(translated), english).toEqual(blanks(english));
});
