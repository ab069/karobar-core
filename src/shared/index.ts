/**
 * Money and permissions, shared by server and browser so the total on screen
 * is computed by the same code that charges it.
 *
 * Money: integer minor units (paisa). Quantity: integer thousandths.
 * Tax rate: integer thousandths of a percent, so 18% is 18000.
 */

export const QTY = 1000;
/** The most one line can hold: a million units. */
export const MAX_QTY = 1_000_000_000;
const PERCENT = 100_000n;

/** a * b / d, rounded half away from zero. Exact: the product never touches a float. */
export function mulDiv(a: number, b: number, d: number | bigint): number {
  const product = BigInt(a) * BigInt(b);
  const divisor = BigInt(d);
  const abs = product < 0n ? -product : product;
  const rounded = (2n * abs + divisor) / (2n * divisor);
  const result = Number(product < 0n ? -rounded : rounded);
  if (!Number.isSafeInteger(result)) throw new RangeError("amount too large");
  return result;
}

export interface CartLine {
  price: number;
  qty: number;
  taxRate: number;
}
export interface Amounts {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
}

const sum = (lines: Amounts[], key: keyof Amounts) => lines.reduce((n, l) => n + l[key], 0);

/**
 * Prices a cart. The bill discount is spread over the lines in proportion to
 * their value, because each line may carry a different tax rate. The shares
 * always add up to the discount exactly.
 */
export function priceCart(cart: CartLine[], discount: number, pricesIncludeTax: boolean): Amounts & { lines: Amounts[] } {
  const subtotals = cart.map((l) => mulDiv(l.price, l.qty, QTY));
  const subtotal = subtotals.reduce((a, b) => a + b, 0);
  if (discount < 0 || discount > subtotal) throw new RangeError("discount must be between zero and the subtotal");

  let seen = 0;
  let given = 0;
  const lines = cart.map((l, i): Amounts => {
    seen += subtotals[i]!;
    const upTo = subtotal === 0 ? 0 : mulDiv(discount, seen, subtotal);
    const share = upTo - given;
    given = upTo;
    const net = subtotals[i]! - share;
    const tax = pricesIncludeTax
      ? mulDiv(net, l.taxRate, PERCENT + BigInt(l.taxRate))
      : mulDiv(net, l.taxRate, PERCENT);
    return { subtotal: subtotals[i]!, discount: share, tax, total: pricesIncludeTax ? net : net + tax };
  });
  return { lines, subtotal, discount, tax: sum(lines, "tax"), total: sum(lines, "total") };
}

/**
 * The part of a sold line to give back when `qty` more units are returned
 * after `already` were. Works from running totals, so returning a line in
 * pieces refunds exactly what was paid, with no paisa lost to rounding.
 */
export function refundShare(paid: number, soldQty: number, already: number, qty: number): number {
  return mulDiv(paid, already + qty, soldQty) - mulDiv(paid, already, soldQty);
}

const cashier = [
  "items.read", "sales.create", "sales.read", "shift.use", "customers.read", "customers.write",
] as const;
const manager = [
  ...cashier, "items.write", "items.cost", "stock.write", "sales.discount", "sales.refund", "sales.readAll",
  "shift.closeAny", "customers.manage", "reports.read", "audit.read",
] as const;
const owner = [...manager, "staff.write", "settings.write", "branches.all"] as const;

export type CorePermission = (typeof owner)[number];
/** Products add their own, such as "orders.write". The server refuses to start if a route names one no role has. */
export type Permission = CorePermission | (string & {});
export type Roles = Record<string, readonly Permission[]>;

/** The core's roles plus the product's. The owner may do everything any role may. */
export function mergeRoles(product: Roles = {}): Roles {
  const core: Roles = { owner, manager, cashier };
  const merged: Roles = {};
  for (const role of new Set([...Object.keys(core), ...Object.keys(product)])) {
    merged[role] = [...new Set([...(core[role] ?? []), ...(product[role] ?? [])])];
  }
  merged.owner = [...new Set(Object.values(merged).flat())];
  return merged;
}
export const can = (me: Pick<Me, "permissions">, permission: Permission) => me.permissions.includes(permission);

/** The largest discount a cashier may give without a manager, in thousandths of a percent. */
export const CASHIER_DISCOUNT_LIMIT = 10_000;
export const discountNeedsManager = (discount: number, subtotal: number) =>
  discount > mulDiv(subtotal, CASHIER_DISCOUNT_LIMIT, PERCENT);

/** How many activity entries the server sends at a time. */
export const AUDIT_PAGE = 100;

/** "account" puts it on the customer's khata. */
export const paymentMethods = ["cash", "card", "wallet", "bank", "account"] as const;
export type PaymentMethod = (typeof paymentMethods)[number];

export interface Me { id: string; code: string; name: string; role: string; branchId: string; permissions: readonly Permission[] }
export interface Branch { id: string; name: string; active: boolean }
export interface Settings {
  shopName: string; address: string; phone: string; taxNo: string; receiptFooter: string;
  currency: string; timezone: string; pricesIncludeTax: boolean;
  /** Private network address of a receipt printer, or empty to print through the browser. */
  printerHost: string;
  /** Dots across the paper: 576 for 80 mm, 384 for 58 mm. */
  printerDots: 384 | 576;
}
export interface Item {
  id: string; name: string; alias: string; barcode: string | null; unit: string; price: number; taxRate: number;
  reorderLevel: number; active: boolean; category: string;
  /** False for services, which never run out. */
  trackStock: boolean;
  /** What the caller's own branch has. */
  stock: number;
  /** Only sent to staff with items.cost. */
  cost?: number;
}
export interface SaleLine extends Amounts {
  id: string; itemId: string | null; name: string; unit: string; qty: number; unitPrice: number; taxRate: number;
  /** Units of this line already returned. */
  returned: number;
}
export interface Payment { method: PaymentMethod; amount: number; tendered: number; reference: string }
export interface SaleSummary extends Amounts {
  id: string; number: number; at: string; staffName: string; refundOf: string | null; reason: string | null; note: string;
  customerId: string | null; customerName: string | null; branchName: string;
}
export interface Customer {
  id: string; name: string; phone: string; address: string; note: string; creditLimit: number; active: boolean;
  /** What they owe the shop. Negative when they have paid in advance. */
  balance: number;
}
export interface CustomerEntry {
  id: string; at: string; staffName: string; kind: "sale" | "payment" | "adjust"; amount: number; note: string;
  saleId: string | null; number: number | null; method: string | null;
}
export interface Sale extends SaleSummary { lines: SaleLine[]; payments: Payment[] }
export interface Shift {
  id: string; staffName: string; openedAt: string; openingFloat: number; closedAt: string | null;
  counted: number | null; expected: number | null; cashSales: number; cashMoved: number;
  /** Cash customers paid towards what they owe, less any paid back. */
  cashCollected: number;
}
export interface Report {
  sales: number; refunds: number; subtotal: number; discount: number; tax: number; total: number; profit: number;
  byMethod: { method: PaymentMethod; amount: number }[];
  /** Money customers paid towards their accounts. */
  collected: { method: string; amount: number }[];
  byDay: { day: string; total: number }[];
  topItems: { name: string; unit: string; qty: number; total: number }[];
}

/**
 * Reads a typed number such as "1,250.50" as an integer: scale 2 for money,
 * 3 for quantities and tax rates. Returns null if it is not a plain positive
 * number, or has more decimals than the scale can hold.
 */
export function parseDecimal(text: string, scale: number): number | null {
  const match = /^(\d+)(?:\.(\d*))?$/.exec(text.replaceAll(",", "").trim());
  if (!match || (match[2]?.length ?? 0) > scale) return null;
  const n = Number(match[1]! + (match[2] ?? "").padEnd(scale, "0"));
  return Number.isSafeInteger(n) ? n : null;
}

/** The reverse of parseDecimal, without trailing zeros: formatDecimal(125000, 2) is "1,250". */
export function formatDecimal(n: number, scale: number): string {
  const digits = String(Math.abs(n)).padStart(scale + 1, "0");
  const whole = digits.slice(0, -scale).replace(/\B(?=(\d{3})+$)/g, ",");
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  // Money is read as rupees and paisa, so half a rupee is .50, never .5
  const shown = scale === 2 && fraction ? fraction.padEnd(2, "0") : fraction;
  return `${n < 0 ? "−" : ""}${whole}${shown ? `.${shown}` : ""}`;
}

/** Splits CSV text into rows of cells. Understands quotes, doubled quotes and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [[]];
  let cell = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (source[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === "," || c === "\n") {
      rows.at(-1)!.push(cell);
      cell = "";
      if (c === "\n") rows.push([]);
    } else cell += c;
  }
  rows.at(-1)!.push(cell);
  return rows.filter((row) => row.some((v) => v.trim() !== ""));
}
