import { describe, expect, it } from "vitest";
import { discountNeedsManager, formatDecimal, mulDiv, parseDecimal, priceCart, refundShare } from "../src/shared/index.ts";

/** Small seeded generator, so a failure can be repeated. */
function random(seed: number) {
  return (max: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % max;
  };
}

describe("mulDiv", () => {
  it.each([[5, 1, 2, 3], [-5, 1, 2, -3], [4, 1, 3, 1], [0, 9, 7, 0]])("%i * %i / %i = %i", (a, b, d, out) => {
    expect(mulDiv(a, b, d)).toBe(out);
  });
  it("stays exact where a float would not", () => {
    expect(mulDiv(9_007_199_254_740_991, 3, 3)).toBe(9_007_199_254_740_991);
  });
  it("refuses a result it cannot hold", () => {
    expect(() => mulDiv(Number.MAX_SAFE_INTEGER, 2, 1)).toThrow("too large");
  });
});

describe("priceCart", () => {
  it("adds tax on top, or finds it inside the price", () => {
    const cart = [{ price: 11_800, qty: 1000, taxRate: 18_000 }];
    expect(priceCart(cart, 0, true)).toMatchObject({ tax: 1_800, total: 11_800 });
    expect(priceCart(cart, 0, false)).toMatchObject({ tax: 2_124, total: 13_924 });
  });
  it("prices goods sold by weight", () => {
    expect(priceCart([{ price: 32_000, qty: 1_250, taxRate: 0 }], 0, true).total).toBe(40_000);
  });
  it("refuses a discount larger than the bill", () => {
    expect(() => priceCart([{ price: 100, qty: 1000, taxRate: 0 }], 101, true)).toThrow("discount");
  });
  it("never loses or invents a paisa, over 2,000 random carts", () => {
    const next = random(7);
    for (let n = 0; n < 2_000; n++) {
      const cart = Array.from({ length: 1 + next(8) }, () => ({ price: next(50_000), qty: 1 + next(5_000), taxRate: next(3) * 9_000 }));
      const subtotal = priceCart(cart, 0, true).subtotal;
      const discount = next(subtotal + 1);
      const inclusive = next(2) === 0;
      const p = priceCart(cart, discount, inclusive);
      expect(p.lines.reduce((a, l) => a + l.discount, 0)).toBe(discount);
      expect(p.total).toBe(p.subtotal - p.discount + (inclusive ? 0 : p.tax));
      for (const l of p.lines) expect(Math.min(l.discount, l.tax, l.total)).toBeGreaterThanOrEqual(0);
    }
  });
});

it("returning a line in pieces refunds exactly what was paid", () => {
  const next = random(11);
  for (let n = 0; n < 1_000; n++) {
    const paid = next(100_000);
    const sold = 1 + next(20);
    let back = 0;
    for (let done = 0; done < sold; done++) back += refundShare(paid, sold, done, 1);
    expect(back).toBe(paid);
  }
});

it("lets a cashier give up to 10 percent", () => {
  expect(discountNeedsManager(1_000, 10_000)).toBe(false);
  expect(discountNeedsManager(1_001, 10_000)).toBe(true);
});

describe("typed numbers", () => {
  it.each([["1,250.5", 2, 125_050], ["0.29", 2, 29], ["1.005", 3, 1_005], ["7", 2, 700], ["7.", 2, 700]])("reads %s", (text, scale, n) => {
    expect(parseDecimal(text, scale)).toBe(n);
  });
  it.each(["", "abc", "-5", "1.005", "1e5", ".5", "99999999999999999"])("refuses %j as money", (text) => {
    expect(parseDecimal(text, 2)).toBeNull();
  });
  it.each([[125_000, 2, "1,250"], [125_050, 2, "1,250.50"], [-5, 2, "−0.05"], [1_250, 3, "1.25"], [0, 2, "0"], [123_456_789, 2, "1,234,567.89"]])("shows %i", (n, scale, text) => {
    expect(formatDecimal(n, scale)).toBe(text);
  });
});
