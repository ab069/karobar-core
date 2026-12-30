import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AUDIT_PAGE, can, formatDecimal, parseDecimal, paymentMethods, refundShare, roles,
  type Me, type PaymentMethod, type Report, type Role, type Sale, type SaleSummary, type Settings, type Shift,
} from "../shared/index.ts";
import {
  api, ApiError, Dialog, Field, Form, Loaded, Money, newId, useLang, useLoad, useMoney, useSettings, useToast, useWhen,
} from "./kit.tsx";
import { english } from "./phrases.ts";

/** Reads a typed amount of money, or explains what is wrong with it. */
export function readMoney(data: FormData, name: string): number {
  const n = parseDecimal(String(data.get(name)), 2);
  if (n === null) throw new Error("Enter an amount like 1250 or 1250.50");
  return n;
}

// ---- Cash drawer

export function DrawerScreen({ me }: { me: Me }) {
  const { t } = useLang();
  const when = useWhen();
  const shift = useLoad<{ shift: Shift | null }>("/shift");
  const [open, setOpen] = useState<"cash" | "close">();
  const [closed, setClosed] = useState<Shift>();
  const cashId = useRef(newId());

  return (
    <section className="narrow">
      <h1>{t("Drawer")}</h1>
      <Loaded from={shift}>{({ shift: now }) => now ? (
        <>
          <dl className="ledger facts">
            <div><dt>{t("Opened at")}</dt><dd>{when.full(now.openedAt)}</dd></div>
            <div><dt>{t("Starting cash")}</dt><dd><Money value={now.openingFloat} /></dd></div>
            <div><dt>{t("Cash added or taken out")}</dt><dd><Money value={now.cashMoved} /></dd></div>
          </dl>
          <div className="actions">
            <button type="button" onClick={() => setOpen("cash")}>{t("Add or take out cash")}</button>
            <button type="button" className="primary" onClick={() => setOpen("close")}>{t("Close drawer")}</button>
          </div>
        </>
      ) : (
        <>
          <p>{t("Count the cash you are starting with, then open the drawer to begin selling.")}</p>
          <Form submit={t("Open drawer")} onSubmit={async (data) => {
            const openingFloat = readMoney(data, "float");
            // Reload even after an error: the drawer may have opened although the answer got lost.
            await api("POST", "/shift/open", { openingFloat }).finally(shift.reload);
          }}>
            <Field label={t("Starting cash")} name="float" inputMode="decimal" required dir="ltr" />
          </Form>
        </>
      )}</Loaded>

      {open === "cash" && (
        <Dialog title={t("Add or take out cash")} onClose={() => setOpen(undefined)}>
          <Form submit={t("Save")} onSubmit={async (data) => {
            const entry = { id: cashId.current, direction: data.get("direction"), amount: readMoney(data, "amount"), reason: data.get("reason") };
            try {
              await api("POST", "/shift/cash", entry);
            } catch (e) {
              if (e instanceof ApiError && e.code === "already_saved") { cashId.current = newId(); await shift.reload(); }
              throw e;
            }
            cashId.current = newId();
            setOpen(undefined);
            await shift.reload();
          }}>
            <fieldset className="choices">
              <label><input type="radio" name="direction" value="out" defaultChecked />{t("Take out")}</label>
              <label><input type="radio" name="direction" value="in" />{t("Add")}</label>
            </fieldset>
            <Field label={t("Amount")} name="amount" inputMode="decimal" required autoFocus dir="ltr" />
            <Field label={t("Reason")} name="reason" required maxLength={200} />
          </Form>
        </Dialog>
      )}
      {open === "close" && (
        <CountDrawer title={t("Close drawer")} path="/shift/close" onClose={() => setOpen(undefined)}
          onDone={async (done) => { setOpen(undefined); setClosed(done); await shift.reload(); }} />
      )}
      {can(me.role, "shift.closeAny") && <OtherDrawers onClosed={setClosed} />}
      {closed && <DrawerClosed shift={closed} onClose={() => setClosed(undefined)} />}
    </section>
  );
}

function CountDrawer({ title, path, onClose, onDone }: { title: string; path: string; onClose: () => void; onDone: (shift: Shift) => Promise<void> }) {
  const { t } = useLang();
  return (
    <Dialog title={title} onClose={onClose}>
      <Form submit={t("Close drawer")} onSubmit={async (data) => {
        const { shift } = await api<{ shift: Shift }>("POST", path, { counted: readMoney(data, "counted") });
        await onDone(shift);
      }}>
        <Field label={t("Cash counted")} name="counted" inputMode="decimal" required autoFocus dir="ltr"
          hint={t("Count the cash before you look at the expected amount.")} />
      </Form>
    </Dialog>
  );
}

/** Lets a manager settle a drawer that someone left open. */
function OtherDrawers({ onClosed }: { onClosed: (shift: Shift) => void }) {
  const { t } = useLang();
  const when = useWhen();
  const drawers = useLoad<Pick<Shift, "id" | "staffName" | "openedAt">[]>("/shifts/open");
  const [picked, setPicked] = useState<{ id: string; staffName: string }>();
  if (drawers.data?.length === 0) return null;
  return (
    <>
      <h2>{t("Other open drawers")}</h2>
      <Loaded from={drawers}>{(rows) => (
        <dl className="ledger facts">{rows.map((d) => (
          <div key={d.id}><dt><bdi>{d.staffName}</bdi><small>{when.full(d.openedAt)}</small></dt>
            <dd><button type="button" onClick={() => setPicked(d)} aria-label={t("Close {name}'s drawer", { name: d.staffName })}>{t("Close drawer")}</button></dd></div>
        ))}</dl>
      )}</Loaded>
      {picked && <CountDrawer title={t("Close {name}'s drawer", { name: picked.staffName })} path={`/shifts/${picked.id}/close`}
        onClose={() => setPicked(undefined)} onDone={async (done) => { setPicked(undefined); onClosed(done); await drawers.reload(); }} />}
    </>
  );
}

function DrawerClosed({ shift, onClose }: { shift: Shift; onClose: () => void }) {
  const { t } = useLang();
  const money = useMoney();
  const gap = shift.counted! - shift.expected!;
  return (
    <Dialog title={t("Drawer closed")} onClose={onClose}>
      <p className={gap < 0 ? "verdict short" : "verdict"}>
        {gap === 0 ? t("The drawer matches.") : t(gap > 0 ? "{amount} more than expected" : "{amount} less than expected", { amount: money(Math.abs(gap)) })}
      </p>
      <dl className="ledger facts">
        <div><dt>{t("Starting cash")}</dt><dd><Money value={shift.openingFloat} /></dd></div>
        <div><dt>{t("Cash from sales")}</dt><dd><Money value={shift.cashSales} /></dd></div>
        <div><dt>{t("Cash added or taken out")}</dt><dd><Money value={shift.cashMoved} /></dd></div>
        <div><dt>{t("Should be in the drawer")}</dt><dd><Money value={shift.expected!} /></dd></div>
        <div><dt>{t("Cash counted")}</dt><dd><Money value={shift.counted!} /></dd></div>
      </dl>
    </Dialog>
  );
}

// ---- Receipts, sales and refunds

function ReceiptPaper({ sale }: { sale: Sale }) {
  const { t } = useLang();
  const { settings } = useSettings();
  const when = useWhen();
  const change = sale.payments.reduce((n, p) => n + p.tendered - p.amount, 0);
  const taxOnTop = sale.total !== sale.subtotal - sale.discount;
  return (
    <div className="receipt">
      <h3><bdi>{settings.shopName}</bdi></h3>
      {settings.address && <p><bdi>{settings.address}</bdi></p>}
      {settings.phone && <p><bdi dir="ltr">{settings.phone}</bdi></p>}
      {settings.taxNo && <p>{t("Tax no.")} <bdi dir="ltr">{settings.taxNo}</bdi></p>}
      <p className="meta"><bdi dir="ltr">#{sale.number}</bdi> <time>{when.full(sale.at)}</time></p>
      {sale.refundOf && <p className="meta">{t("Refund for an earlier sale")}</p>}
      <table>
        <tbody>
          {sale.lines.map((l) => (
            <tr key={l.id}>
              <td><bdi>{l.name}</bdi><br /><bdi dir="ltr" className="num">{formatDecimal(l.qty, 3)} {l.unit} × {formatDecimal(l.unitPrice, 2)}</bdi></td>
              <td><bdi dir="ltr" className="num">{formatDecimal(l.subtotal, 2)}</bdi></td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          {(sale.discount !== 0 || taxOnTop) && <tr><td>{t("Subtotal")}</td><td><Money value={sale.subtotal} /></td></tr>}
          {sale.discount !== 0 && <tr><td>{t("Discount")}</td><td><Money value={-sale.discount} /></td></tr>}
          {sale.tax !== 0 && <tr><td>{t(taxOnTop ? "Tax" : "Tax included")}</td><td><Money value={sale.tax} /></td></tr>}
          <tr className="grand"><td>{t("Total")}</td><td><Money value={sale.total} /></td></tr>
          {sale.payments.map((p) => <tr key={p.method}><td>{t(p.method)}</td><td><Money value={p.tendered} /></td></tr>)}
          {change > 0 && <tr><td>{t("Change")}</td><td><Money value={change} /></td></tr>}
        </tfoot>
      </table>
      <p className="meta">{t("Served by {name}", { name: sale.staffName })}</p>
      {settings.receiptFooter && <p><bdi>{settings.receiptFooter}</bdi></p>}
    </div>
  );
}

/** The receipt on screen, plus a hidden copy that is the only thing the printer sees. */
export function Receipt({ sale }: { sale: Sale }) {
  const { t } = useLang();
  return (
    <>
      <ReceiptPaper sale={sale} />
      {createPortal(<div className="print-only" aria-hidden="true"><ReceiptPaper sale={sale} /></div>, document.body)}
      <button type="button" onClick={() => window.print()}>{t("Print receipt")}</button>
    </>
  );
}

function DayRange({ range, onChange }: { range: { from: string; to: string }; onChange: (range: { from: string; to: string }) => void }) {
  const { t } = useLang();
  return (
    <div className="range">
      <Field label={t("From")} type="date" value={range.from} max={range.to} required
        onChange={(e) => e.target.value && onChange({ from: e.target.value, to: e.target.value > range.to ? e.target.value : range.to })} />
      <Field label={t("To")} type="date" value={range.to} min={range.from} required
        onChange={(e) => e.target.value && onChange({ from: e.target.value < range.from ? e.target.value : range.from, to: e.target.value })} />
    </div>
  );
}
function useDayRange() {
  const today = useWhen().today();
  return useState({ from: today, to: today });
}

export function SalesScreen({ me }: { me: Me }) {
  const { t } = useLang();
  const when = useWhen();
  const [range, setRange] = useDayRange();
  const sales = useLoad<SaleSummary[]>(`/sales?from=${range.from}&to=${range.to}`);
  const [picked, setPicked] = useState<string>();
  return (
    <section>
      <div className="title"><h1>{t("Sales")}</h1><DayRange range={range} onChange={setRange} /></div>
      <Loaded from={sales}>{(rows) => rows.length === 0 ? <p className="quiet">{t("No sales on these days.")}</p> : (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Receipt")}</th><th>{t("Time")}</th><th>{t("Staff")}</th><th className="end">{t("Total")}</th></tr></thead>
          <tbody>{rows.map((s) => (
            <tr key={s.id}>
              <td><button type="button" className="link num" onClick={() => setPicked(s.id)}><bdi dir="ltr">#{s.number}</bdi></button></td>
              <td>{when.full(s.at)}</td>
              <td><bdi>{s.staffName}</bdi></td>
              <td className="end">{s.refundOf && <span className="tag">{t("Refund")}</span>} <Money value={s.total} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}</Loaded>
      {picked && <SaleDialog id={picked} me={me} onClose={() => setPicked(undefined)} onChange={sales.reload} />}
    </section>
  );
}

function SaleDialog({ id, me, onClose, onChange }: { id: string; me: Me; onClose: () => void; onChange: () => Promise<void> }) {
  const { t } = useLang();
  const sale = useLoad<Sale>(`/sales/${id}`);
  const [refunding, setRefunding] = useState(false);
  return (
    <Dialog title={t(refunding ? "Refund items" : "Receipt")} onClose={onClose}>
      <Loaded from={sale}>{(s) => refunding
        ? <RefundForm sale={s} onDone={async () => { onClose(); await onChange(); }} />
        : (
          <>
            <Receipt sale={s} />
            {can(me.role, "sales.refund") && !s.refundOf && s.lines.some((l) => l.returned < l.qty)
              && <button type="button" onClick={() => setRefunding(true)}>{t("Refund items")}</button>}
          </>
        )}</Loaded>
    </Dialog>
  );
}

function RefundForm({ sale, onDone }: { sale: Sale; onDone: () => Promise<void> }) {
  const { t } = useLang();
  const money = useMoney();
  const toast = useToast();
  const id = useRef(newId());
  const [typed, setTyped] = useState<Record<string, string>>({});
  const lines = sale.lines.filter((l) => l.returned < l.qty)
    .map((l) => ({ line: l, qty: typed[l.id] ? parseDecimal(typed[l.id]!, 3) : 0 }));
  const valid = lines.every(({ line, qty }) => qty !== null && qty <= line.qty - line.returned);
  const amount = valid ? lines.reduce((n, { line, qty }) => n + (qty ? refundShare(line.total, line.qty, line.returned, qty) : 0), 0) : 0;
  return (
    <Form submit={t("Refund {amount}", { amount: money(amount) })} onSubmit={async (data) => {
      const back = lines.filter((l) => l.qty);
      if (!valid || back.length === 0) throw new Error("Enter a quantity to return.");
      await api("POST", `/sales/${sale.id}/refund`, {
        id: id.current, method: data.get("method"), reason: data.get("reason"),
        lines: back.map(({ line, qty }) => ({ lineId: line.id, qty })),
      });
      toast(t("Refunded"));
      await onDone();
    }}>
      {lines.map(({ line }) => (
        <Field key={line.id} label={line.name} inputMode="decimal" placeholder="0" dir="ltr" value={typed[line.id] ?? ""}
          aria-label={`${line.name}: ${t("Quantity to return")}`} hint={t("{n} left to return", { n: `${formatDecimal(line.qty - line.returned, 3)} ${line.unit}` })}
          onChange={(e) => setTyped({ ...typed, [line.id]: e.target.value })} />
      ))}
      <PaymentChoice legend={t("Pay back by")} />
      <Field label={t("Reason")} name="reason" required maxLength={200} />
    </Form>
  );
}

function PaymentChoice({ legend }: { legend: string }) {
  const { t } = useLang();
  return (
    <fieldset className="choices">
      <legend>{legend}</legend>
      {paymentMethods.map((m: PaymentMethod) => <label key={m}><input type="radio" name="method" value={m} defaultChecked={m === "cash"} />{t(m)}</label>)}
    </fieldset>
  );
}

// ---- Reports

export function ReportsScreen() {
  const { t } = useLang();
  const [range, setRange] = useDayRange();
  const report = useLoad<Report>(`/reports?from=${range.from}&to=${range.to}`);
  return (
    <section>
      <div className="title"><h1>{t("Reports")}</h1><DayRange range={range} onChange={setRange} /></div>
      <Loaded from={report}>{(r) => (
        <div className="report">
          <dl className="ledger facts">
            <div className="grand"><dt>{t("Net sales")}<small>{t("Sales: {sales}. Refunds: {refunds}.", { sales: r.sales, refunds: r.refunds })}</small></dt><dd><Money value={r.total} /></dd></div>
            <div><dt>{t("Profit before expenses")}</dt><dd><Money value={r.profit} /></dd></div>
            <div><dt>{t("Discounts given")}</dt><dd><Money value={r.discount} /></dd></div>
            <div><dt>{t("Tax collected")}</dt><dd><Money value={r.tax} /></dd></div>
          </dl>
          {r.byMethod.length > 0 && <div><h2>{t("How people paid")}</h2><dl className="ledger facts">
            {r.byMethod.map((m) => <div key={m.method}><dt>{t(m.method)}</dt><dd><Money value={m.amount} /></dd></div>)}
          </dl></div>}
          {r.topItems.length > 0 && <div><h2>{t("Best sellers")}</h2><table className="ledger rows">
            <thead><tr><th>{t("Item")}</th><th className="end">{t("Quantity")}</th><th className="end">{t("Total")}</th></tr></thead>
            <tbody>{r.topItems.map((i, n) => <tr key={n}><td><bdi>{i.name}</bdi></td>
              <td className="end"><bdi dir="ltr" className="num">{formatDecimal(i.qty, 3)} {i.unit}</bdi></td><td className="end"><Money value={i.total} /></td></tr>)}</tbody>
          </table></div>}
          {r.byDay.length > 1 && <div><h2>{t("Each day")}</h2><dl className="ledger facts">
            {r.byDay.map((d) => <div key={d.day}><dt><bdi dir="ltr" className="num">{d.day}</bdi></dt><dd><Money value={d.total} /></dd></div>)}
          </dl></div>}
        </div>
      )}</Loaded>
    </section>
  );
}

// ---- Staff, settings, activity

interface StaffRow extends Me { active: boolean }

export function StaffScreen() {
  const { t } = useLang();
  const staff = useLoad<StaffRow[]>("/staff");
  const [editing, setEditing] = useState<StaffRow | "new">();
  const row = editing === "new" ? undefined : editing;
  return (
    <section>
      <div className="title"><h1>{t("Staff")}</h1><button type="button" className="primary" onClick={() => setEditing("new")}>{t("Add staff")}</button></div>
      <Loaded from={staff}>{(rows) => (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Name")}</th><th>{t("Staff code")}</th><th>{t("Role")}</th></tr></thead>
          <tbody>{rows.map((s) => (
            <tr key={s.id}>
              <td><button type="button" className="link" onClick={() => setEditing(s)}><bdi>{s.name}</bdi></button> {!s.active && <span className="tag">{t("Switched off")}</span>}</td>
              <td><bdi dir="ltr">{s.code}</bdi></td>
              <td>{t(s.role)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}</Loaded>
      {editing && (
        <Dialog title={t(row ? "Edit staff" : "Add staff")} onClose={() => setEditing(undefined)}>
          <Form submit={t("Save")} onSubmit={async (data) => {
            const secret = String(data.get("secret"));
            const fields = { name: data.get("name"), role: data.get("role") as Role, ...(secret ? { secret } : {}) };
            if (row) await api("PATCH", `/staff/${row.id}`, { ...fields, active: data.has("active") });
            else await api("POST", "/staff", { ...fields, code: data.get("code") });
            setEditing(undefined);
            await staff.reload();
          }}>
            <Field label={t("Name")} name="name" defaultValue={row?.name} required maxLength={80} autoFocus />
            {!row && <Field label={t("Staff code")} name="code" required maxLength={32} autoCapitalize="none" dir="ltr" />}
            <fieldset className="choices"><legend>{t("Role")}</legend>
              {roles.toReversed().map((r) => <label key={r}><input type="radio" name="role" value={r} defaultChecked={r === (row?.role ?? "cashier")} />{t(r)}</label>)}
            </fieldset>
            <Field label={t(row ? "New PIN" : "PIN")} name="secret" type="password" autoComplete="new-password" minLength={6} required={!row} dir="ltr"
              hint={t(row ? "Leave empty to keep the current PIN." : "At least 6 characters.")} />
            {row && <label className="check"><input type="checkbox" name="active" defaultChecked={row.active} />{t("Can sign in")}</label>}
          </Form>
        </Dialog>
      )}
    </section>
  );
}

export function SettingsScreen() {
  const { t } = useLang();
  const { settings, reload } = useSettings();
  const toast = useToast();
  const text = (name: Exclude<keyof Settings, "pricesIncludeTax">, label: string, max: number) =>
    <Field label={label} name={name} defaultValue={settings[name]} maxLength={max} />;
  return (
    <section className="narrow">
      <h1>{t("Settings")}</h1>
      <Form submit={t("Save")} onSubmit={async (data) => {
        await api("PUT", "/settings", { ...Object.fromEntries(data), pricesIncludeTax: data.has("pricesIncludeTax") });
        await reload();
        toast(t("Saved"));
      }}>
        {text("shopName", t("Shop name"), 80)}
        {text("address", t("Address"), 200)}
        {text("phone", t("Phone"), 40)}
        {text("taxNo", t("Tax number"), 40)}
        {text("receiptFooter", t("Message under the receipt"), 200)}
        {text("currency", t("Currency code"), 3)}
        {text("timezone", t("Time zone"), 60)}
        <label className="check"><input type="checkbox" name="pricesIncludeTax" defaultChecked={settings.pricesIncludeTax} />{t("Prices already include tax")}</label>
      </Form>
    </section>
  );
}

interface AuditRow { id: number; at: string; staffName: string | null; action: string; detail: Record<string, unknown> }

/** What each logged field is called, and how to read its number. Fields not listed are for support, not for the owner. */
const auditFields: Record<string, { label: string; as: "money" | "quantity" | "text" }> = {
  name: { label: "Name", as: "text" }, code: { label: "Staff code", as: "text" }, role: { label: "Role", as: "text" },
  price: { label: "Price", as: "money" }, cost: { label: "Cost", as: "money" }, qty: { label: "Stock change", as: "quantity" },
  stock: { label: "In stock", as: "quantity" }, total: { label: "Total", as: "money" }, discount: { label: "Discount", as: "money" },
  amount: { label: "Amount", as: "money" }, openingFloat: { label: "Starting cash", as: "money" }, counted: { label: "Cash counted", as: "money" },
  expected: { label: "Should be in the drawer", as: "money" }, difference: { label: "Difference", as: "money" }, reason: { label: "Reason", as: "text" },
  active: { label: "Active", as: "text" }, secret: { label: "PIN", as: "text" }, barcode: { label: "Barcode", as: "text" },
  taxRate: { label: "Tax %", as: "quantity" }, shopName: { label: "Shop name", as: "text" },
};

function AuditDetail({ detail }: { detail: Record<string, unknown> }) {
  const { t } = useLang();
  const money = useMoney();
  const before = detail.from as Record<string, unknown> | undefined;
  const after = (detail.to as Record<string, unknown> | undefined) ?? detail;
  const show = (key: string, value: unknown) => {
    if (typeof value === "boolean") return t(value ? "Yes" : "No");
    if (typeof value !== "number") return key === "role" ? t(String(value)) : String(value || "–");
    return auditFields[key]!.as === "money" ? money(value) : formatDecimal(value, 3);
  };
  const changed = Object.keys(auditFields).filter((k) => k in after && after[k] !== "" && (!before || before[k] !== after[k]));
  return (
    <ul>{changed.map((k) => (
      <li key={k}><span>{t(auditFields[k]!.label)}</span>{" "}
        {before && <><del><bdi>{show(k, before[k])}</bdi></del>{" "}</>}<bdi>{show(k, after[k])}</bdi></li>
    ))}</ul>
  );
}

const auditActions = Object.keys(english).filter((k) => k === "login" || k.includes("."));

export function ActivityScreen() {
  const { t } = useLang();
  const when = useWhen();
  const selectId = useId();
  const [range, setRange] = useDayRange();
  const [action, setAction] = useState("");
  const [before, setBefore] = useState<number>();
  const log = useLoad<AuditRow[]>(`/audit?from=${range.from}&to=${range.to}${action && `&action=${action}`}${before ? `&before=${before}` : ""}`);
  return (
    <section>
      <div className="title">
        <h1>{t("Activity")}</h1>
        <div className="range">
          <div className="field">
            <label htmlFor={selectId}>{t("Action")}</label>
            <select id={selectId} value={action} onChange={(e) => { setAction(e.target.value); setBefore(undefined); }}>
              <option value="">{t("Everything")}</option>
              {auditActions.map((a) => <option key={a} value={a}>{t(a)}</option>)}
            </select>
          </div>
          <DayRange range={range} onChange={(next) => { setRange(next); setBefore(undefined); }} />
        </div>
      </div>
      <Loaded from={log}>{(rows) => rows.length === 0 ? <p className="quiet">{t("Nothing recorded on these days.")}</p> : (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Time")}</th><th>{t("Staff")}</th><th>{t("Action")}</th><th>{t("Details")}</th></tr></thead>
          <tbody>{rows.map((a) => (
            <tr key={a.id}><td>{when.full(a.at)}</td><td><bdi>{a.staffName}</bdi></td><td>{t(a.action)}</td>
              <td className="detail"><AuditDetail detail={a.detail} /></td></tr>
          ))}</tbody>
        </table></div>
      )}</Loaded>
      <div className="actions">
        {before && <button type="button" onClick={() => setBefore(undefined)}>{t("Back to newest")}</button>}
        {log.data?.length === AUDIT_PAGE && <button type="button" onClick={() => setBefore(log.data!.at(-1)!.id)}>{t("Show older")}</button>}
      </div>
    </section>
  );
}
