import { useEffect, useId, useRef, useState } from "react";
import { can, formatDecimal, type Customer, type CustomerEntry, type Me } from "../shared/index.ts";
import { api, ApiError, Dialog, edited, Field, Form, Loaded, Money, newId, readMoney, useLang, useLoad, useMoney, useToast, useWhen, type Translate } from "./kit.tsx";

/** Waits until typing pauses, so each keystroke isn't a request. */
export function useSettled<T>(value: T, ms = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** Finds a customer by name or phone, or adds a new one without leaving the screen. */
export function CustomerPicker({ label, value, onChange, required }: {
  label: string; value: Customer | undefined; onChange: (customer: Customer | undefined) => void; required?: boolean;
}) {
  const { t } = useLang();
  const [typed, setTyped] = useState("");
  const [adding, setAdding] = useState(false);
  const q = useSettled(typed.trim());
  const found = useLoad<Customer[]>(`/customers?q=${encodeURIComponent(q)}`);
  if (value) {
    return (
      <div className="field"><span className="label">{label}</span>
        <div className="picked"><span><bdi>{value.name}</bdi> <small className="num">{value.phone}</small></span>
          <button type="button" className="link" onClick={() => onChange(undefined)}>{t("Change customer")}</button></div>
        {value.balance > 0 && <p className="hint">{t("Already owes")} <Money value={value.balance} /></p>}
      </div>
    );
  }
  return (
    <div className="picker">
      <Field label={label} type="search" value={typed} placeholder={t("Name or phone number")} aria-required={required}
        onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          if (found.fresh && q === typed.trim() && found.data?.length === 1) onChange(found.data[0]);
        }} />
      {q !== "" && <Loaded from={found}>{(rows) => (
        <ul className="matches">{rows.slice(0, 6).map((c) => (
          <li key={c.id}><button type="button" onClick={() => onChange(c)}><bdi>{c.name}</bdi> <small className="num">{c.phone}</small></button></li>
        ))}{rows.length > 6 && <li className="quiet">{t("More people match. Type more of the name, or the phone number.")}</li>}
          <li><button type="button" className="link" onClick={() => setAdding(true)}>{t("Add {name} as new", { name: typed.trim() })}</button></li></ul>
      )}</Loaded>}
      {adding && <CustomerForm name={typed.trim()} onClose={() => setAdding(false)} onSaved={(c) => { setAdding(false); onChange(c); }} />}
    </div>
  );
}

export function CustomerForm({ customer, name = "", me, onClose, onSaved }: {
  customer?: Customer; name?: string; me?: Me; onClose: () => void; onSaved: (customer: Customer) => void;
}) {
  const { t } = useLang();
  const id = useRef(newId());
  const [was] = useState(customer);
  const manages = me && can(me, "customers.manage");
  return (
    <Dialog title={t(customer ? "Edit customer" : "Add customer")} onClose={onClose}>
      <Form submit={t("Save")} onSubmit={async (data) => {
        const fields = {
          name: data.get("name"), phone: data.get("phone"), address: data.get("address"), note: data.get("note"),
          ...(manages ? { creditLimit: readMoney(data, "creditLimit") } : {}), ...(customer && manages ? { active: data.has("active") } : {}),
        };
        const changes = was && edited(was, fields);
        onSaved(changes ? (Object.keys(changes).length > 0 ? await api<Customer>("PATCH", `/customers/${was.id}`, changes) : was)
          : await api<Customer>("POST", "/customers", { id: id.current, ...fields }));
      }}>
        <Field label={t("Name")} name="name" defaultValue={customer?.name ?? name} required maxLength={120} autoFocus />
        <Field label={t("Phone")} name="phone" type="tel" defaultValue={customer?.phone} maxLength={40} dir="ltr" />
        <Field label={t("Address")} name="address" defaultValue={customer?.address} maxLength={200} />
        <Field label={t("Note")} name="note" defaultValue={customer?.note} maxLength={500} />
        {manages && <Field label={t("Credit limit")} name="creditLimit" defaultValue={formatDecimal(customer?.creditLimit ?? 0, 2)} inputMode="decimal" required dir="ltr"
          hint={t("The most a cashier may put on this account. A manager can go over it.")} />}
        {customer && manages && <label className="check"><input type="checkbox" name="active" defaultChecked={customer.active} />{t("Active")}</label>}
      </Form>
    </Dialog>
  );
}

function Balance({ value }: { value: number }) {
  const { t } = useLang();
  return value < 0 ? <><Money value={-value} /> <span className="tag paid">{t("Paid ahead")}</span></> : <Money value={value} />;
}

export function CustomersScreen({ me }: { me: Me }) {
  const { t } = useLang();
  const [typed, setTyped] = useState("");
  const [owing, setOwing] = useState(false);
  const [open, setOpen] = useState<string>();
  const [adding, setAdding] = useState(false);
  const q = useSettled(typed.trim());
  const list = useLoad<Customer[]>(`/customers?q=${encodeURIComponent(q)}${owing ? "&owing=1" : ""}`);
  return (
    <section>
      <div className="title"><h1>{t("Customers")}</h1><button type="button" className="primary" onClick={() => setAdding(true)}>{t("Add customer")}</button></div>
      <div className="filters">
        <input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t("Name or phone number")} placeholder={t("Name or phone number")} />
        <label className="check"><input type="checkbox" checked={owing} onChange={(e) => setOwing(e.target.checked)} />{t("Only those who owe")}</label>
      </div>
      <Loaded from={list}>{(rows) => rows.length === 0 ? <p className="quiet">{t(q || owing ? "Nobody matches." : "Add customers to sell on account and see what they owe.")}</p> : (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Name")}</th><th>{t("Phone")}</th><th className="end">{t("Owes")}</th></tr></thead>
          <tbody>{rows.map((c) => (
            <tr key={c.id}><td><button type="button" className="link" onClick={() => setOpen(c.id)}><bdi>{c.name}</bdi></button></td>
              <td><bdi dir="ltr" className="num">{c.phone}</bdi></td><td className="end"><Balance value={c.balance} /></td></tr>
          ))}</tbody>
        </table>
          {rows.length === 100 && <p className="quiet">{t("Only the first {n} are shown. Search to find the rest.", { n: 100 })}</p>}</div>
      )}</Loaded>
      {adding && <CustomerForm me={me} onClose={() => setAdding(false)} onSaved={(c) => { setAdding(false); setOpen(c.id); void list.reload(); }} />}
      {open && <CustomerDialog id={open} me={me} onClose={() => { setOpen(undefined); void list.reload(); }} />}
    </section>
  );
}

function entryName(entry: CustomerEntry, t: Translate): string {
  if (entry.kind === "adjust") return t("Correction");
  if (entry.kind === "payment") return t("Payment");
  return entry.amount < 0 ? t("Refund") : t("Sale");
}

/** One customer's account: what they owe, every entry, and buttons to take money or correct it. */
export function CustomerDialog({ id, me, onClose }: { id: string; me: Me; onClose: () => void }) {
  const { t } = useLang();
  const when = useWhen();
  const account = useLoad<{ customer: Customer; entries: CustomerEntry[] }>(`/customers/${id}`);
  const [doing, setDoing] = useState<"pay" | "adjust" | "edit">();
  const done = () => { setDoing(undefined); void account.reload(); };
  return (
    <Dialog title={account.data?.customer.name ?? t("Customer")} onClose={onClose}>
      <Loaded from={account}>{({ customer, entries }) => (
        <>
          <p className="due"><span>{t(customer.balance < 0 ? "Paid ahead" : "Owes")}</span> <Money value={Math.abs(customer.balance)} /></p>
          <div className="actions">
            <button type="button" className="primary" onClick={() => setDoing("pay")}>{t("Take money")}</button>
            {can(me, "customers.manage") && <button type="button" onClick={() => setDoing("adjust")}>{t("Correct balance")}</button>}
            <button type="button" onClick={() => setDoing("edit")}>{t("Edit")}</button>
          </div>
          {entries.length > 0 && <dl className="ledger facts">{entries.map((e) => (
            <div key={e.id}>
              <dt>{entryName(e, t)} {e.number !== null && <bdi dir="ltr" className="num">#{e.number}</bdi>}
                <small>{when.full(e.at)}{e.note && <> <bdi>{e.note}</bdi></>}</small></dt>
              <dd><Money value={e.amount} /></dd>
            </div>
          ))}</dl>}
          {entries.length === 200 && <p className="quiet">{t("Only the newest {n} are shown.", { n: 200 })}</p>}
          {doing === "edit" && <CustomerForm customer={customer} me={me} onClose={() => setDoing(undefined)} onSaved={done} />}
          {(doing === "pay" || doing === "adjust") && <MoneyForm customer={customer} me={me} adjust={doing === "adjust"} onClose={() => { setDoing(undefined); void account.reload(); }} onDone={done} />}
        </>
      )}</Loaded>
    </Dialog>
  );
}

function MoneyForm({ customer, me, adjust, onClose, onDone }: { customer: Customer; me: Me; adjust: boolean; onClose: () => void; onDone: () => void }) {
  const { t } = useLang();
  const toast = useToast();
  const money = useMoney();
  const id = useRef(newId());
  const ways = adjust ? [["less", t("They owe less")], ["more", t("They owe more")]]
    : [["less", t("Money in")], ...(customer.balance < 0 && can(me, "customers.manage") ? [["more", t("Pay back their advance")]] : [])];
  return (
    <Dialog title={t(adjust ? "Correct balance" : "Take money")} onClose={onClose}>
      <Form submit={t("Save")} onSubmit={async (data) => {
        const amount = readMoney(data, "amount");
        if (amount === 0) throw new Error("Enter an amount like 1250 or 1250.50");
        try {
          await api("POST", `/customers/${customer.id}/payments`, {
            id: id.current, method: adjust ? "adjust" : data.get("method"), note: data.get("note"),
            amount: data.get("way") === "more" ? -amount : amount,
          });
        } catch (e) {
          if (e instanceof ApiError && e.code === "already_saved") id.current = newId();
          throw e;
        }
        toast(t("Saved {amount}", { amount: money(amount) }));
        onDone();
      }}>
        {ways.length > 1 ? <fieldset className="choices">{ways.map(([v, text], i) => <label key={v}><input type="radio" name="way" value={v} defaultChecked={i === 0} />{text}</label>)}</fieldset>
          : <input type="hidden" name="way" value="less" />}
        <Field label={t("Amount")} name="amount" inputMode="decimal" required autoFocus dir="ltr"
          placeholder={!adjust && customer.balance > 0 ? formatDecimal(customer.balance, 2) : undefined} />
        {!adjust && <PaidBy methods={["cash", "card", "wallet", "bank"]} />}
        <Field label={t(adjust ? "Reason" : "Note")} name="note" required={adjust} maxLength={200} />
      </Form>
    </Dialog>
  );
}

/** Radio buttons for how money was paid, as a form field called "method". */
export function PaidBy({ methods, legend }: { methods: readonly string[]; legend?: string }) {
  const { t } = useLang();
  return (
    <fieldset className="choices"><legend>{legend ?? t("Paying by")}</legend>
      {methods.map((m, i) => <label key={m}><input type="radio" name="method" value={m} defaultChecked={i === 0} />{t(m)}</label>)}
    </fieldset>
  );
}

/** A labelled drop-down list. */
export function Select({ label, options, hint, ...select }: { label: string; hint?: string; options: readonly (readonly [string, string])[] } & React.ComponentProps<"select">) {
  const id = useId();
  return (
    <div className="field"><label htmlFor={id}>{label}</label>
      <select id={id} aria-describedby={hint ? `${id}-hint` : undefined} {...select}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}
