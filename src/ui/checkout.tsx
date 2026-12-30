import { useRef, useState } from "react";
import { formatDecimal, parseDecimal, paymentMethods, type Customer, type PaymentMethod, type Sale } from "../shared/index.ts";
import { CustomerPicker } from "./customers.tsx";
import { api, ApiError, Dialog, Field, Form, Money, newId, useLang, useMoney, useToast } from "./kit.tsx";
import { usePrinter } from "./print.ts";
import { Receipt } from "./screens.tsx";

export interface PaymentLine { method: PaymentMethod; tendered: number; reference: string }
export interface Paid { payments: PaymentLine[]; customerId: string | null }

/** Shows the change to give and the receipt, and opens the cash drawer when cash was taken. */
export function SaleDone({ sale, earlier = false, onClose }: { sale: Sale; earlier?: boolean; onClose: () => void }) {
  const { t } = useLang();
  const change = sale.payments.reduce((n, p) => n + p.tendered - p.amount, 0);
  return (
    <Dialog title={t("Payment taken")} onClose={onClose}>
      {earlier && <p className="verdict short">{t("This was already saved on the first try. Changes made after that are not in it.")}</p>}
      <p className="verdict">{change > 0 ? <>{t("Give change")} <Money value={change} /></> : t("No change to give")}</p>
      <Receipt sale={sale} />
    </Dialog>
  );
}

/** Opens the cash drawer after a cash sale, if a printer is set up. A printer that is off must not hold up the sale. */
export function useDrawerKick() {
  const { t } = useLang();
  const toast = useToast();
  const printer = usePrinter();
  return (sale: Sale) => {
    if (printer.ready && sale.payments.some((p) => p.method === "cash")) printer.openDrawer().catch((e: Error) => toast(t(e.message)));
  };
}

/**
 * Takes payment for a bill the server works out, such as a table or a room, then shows the receipt.
 * `send` posts the payment to the product's own route and returns the sale.
 */
export function Checkout({ total, customer, send, onClose }: {
  total: number; customer?: Customer | undefined; send: (bill: Paid & { id: string; expectedTotal: number }) => Promise<Sale>;
  /** Called once, with the sale if there was one. */
  onClose: (sale?: Sale) => void;
}) {
  const id = useRef(newId());
  const [done, setDone] = useState<{ sale: Sale; earlier: boolean }>();
  const kick = useDrawerKick();
  if (done) return <SaleDone {...done} onClose={() => onClose(done.sale)} />;
  return <PayDialog total={total} customer={customer} onClose={() => onClose()} onPay={async (paid) => {
    try {
      const sale = await send({ id: id.current, expectedTotal: total, ...paid });
      kick(sale);
      setDone({ sale, earlier: false });
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "id_reused")) throw e;
      // The first try was saved after all, and something was changed since. Show what was really charged.
      setDone({ sale: await api<Sale>("GET", `/sales/${id.current}`), earlier: true });
    }
  }} />;
}

/** Asks how a bill is paid: cash, card, wallet, bank, the customer's account, or one of those with the rest in cash. */
export function PayDialog({ total, customer: known, onClose, onPay }: {
  total: number; customer?: Customer | undefined; onClose: () => void; onPay: (paid: Paid) => Promise<void>;
}) {
  const { t } = useLang();
  // Money paid in advance is used first, and only the rest is asked for.
  const advance = Math.min(total, Math.max(0, -(known?.balance ?? 0)));
  const [method, setMethod] = useState<PaymentMethod>(advance > 0 ? "account" : "cash");
  const [cash, setCash] = useState("");
  const [part, setPart] = useState(advance > 0 && advance < total ? formatDecimal(advance, 2) : "");
  const [reference, setReference] = useState("");
  const [customer, setCustomer] = useState(known);
  const money = useMoney();

  const electronic = method === "cash" ? 0 : part.trim() === "" ? total : parseDecimal(part, 2);
  const cashDue = electronic === null ? total : total - electronic;
  const given = cash.trim() === "" ? cashDue : parseDecimal(cash, 2);

  return (
    <Dialog title={t("Take payment")} onClose={onClose}>
      <p className="due"><span>{t("To pay")}</span> <Money value={total} /></p>
      {known && known.balance !== 0 && <p>{t(known.balance < 0 ? "{name} has paid {amount} in advance" : "{name} already owes {amount}", { name: known.name, amount: money(Math.abs(known.balance)) })}</p>}
      <Form submit={t("Finish sale")} onSubmit={async () => {
        if (electronic === null || given === null) throw new Error("Enter an amount like 1250 or 1250.50");
        if (cashDue < 0) throw new Error("Card and wallet payments are more than the total");
        if (given < cashDue) throw new Error("The payment does not cover the total");
        if (method === "account" && !customer) throw new Error("Choose the customer whose account this goes on");
        const payments: PaymentLine[] = [];
        if (electronic > 0) payments.push({ method, tendered: electronic, reference });
        if (cashDue > 0) payments.push({ method: "cash", tendered: given, reference: "" });
        await onPay({ payments, customerId: customer?.id ?? null });
      }}>
        <fieldset className="choices">
          <legend>{t("Paying by")}</legend>
          {paymentMethods.map((m) => (
            <label key={m}><input type="radio" name="method" checked={method === m} autoFocus={m === method} onChange={() => { setMethod(m); setPart(""); }} />{t(m)}</label>
          ))}
        </fieldset>
        {method !== "cash" && (
          <>
            <Field label={method === "account" ? t("Amount on account") : t("Amount paid by {method}", { method: t(method) })} inputMode="decimal" dir="ltr" value={part} placeholder={formatDecimal(total, 2)}
              hint={t("Leave empty for the full amount. Anything less is paid in cash.")} onChange={(e) => setPart(e.target.value)} />
            {method !== "account" && <Field label={t("Slip number (optional)")} dir="ltr" maxLength={80} value={reference} onChange={(e) => setReference(e.target.value)} />}
          </>
        )}
        {!known && <CustomerPicker label={t(method === "account" ? "Whose account" : "Customer (optional)")} value={customer} onChange={setCustomer} required={method === "account"} />}
        {cashDue > 0 && (
          <Field label={t("Cash received")} inputMode="decimal" dir="ltr" value={cash} placeholder={formatDecimal(cashDue, 2)}
            hint={t("Leave empty if the customer gave the exact amount.")} onChange={(e) => setCash(e.target.value)} />
        )}
        {given !== null && given > cashDue && cashDue > 0 && <p className="verdict">{t("Give change")} <Money value={given - cashDue} /></p>}
      </Form>
    </Dialog>
  );
}
