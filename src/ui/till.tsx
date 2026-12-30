import { useEffect, useMemo, useRef, useState, type ComponentType, type RefObject } from "react";
import {
  can, discountNeedsManager, formatDecimal, MAX_QTY, parseDecimal, priceCart, type Item, type Me, type Sale, type Shift,
} from "../shared/index.ts";
import { PayDialog, SaleDone, useDrawerKick } from "./checkout.tsx";
import { api, ApiError, Field, Form, Loaded, Money, newId, useLang, useLoad, useSettings, useToast } from "./kit.tsx";

interface Line { item: Item; qty: number; typed: string }
const SHOWN = 60;

/** Lets a product ask for more with a sale, such as a prescription. `value` is sent to the server as `extra`. */
export type SaleExtra = ComponentType<{ lines: { item: Item; qty: number }[]; value: unknown; onChange: (value: unknown) => void }>;

export function SellScreen({ me, extra }: { me: Me; extra?: SaleExtra }) {
  const shift = useLoad<{ shift: Shift | null }>("/shift");
  return <Loaded from={shift}>{({ shift: open }) => open ? <Till me={me} extra={extra} /> : <OpenFirst onOpen={shift.reload} />}</Loaded>;
}

/** Selling needs an open drawer, so offer to open it right here. */
export function OpenFirst({ onOpen }: { onOpen: () => Promise<void> }) {
  const { t } = useLang();
  return (
    <section className="narrow">
      <h1>{t("Your drawer is closed")}</h1>
      <p>{t("Count the cash you are starting with, then open the drawer to begin selling.")}</p>
      <Form submit={t("Open drawer")} onSubmit={async (data) => {
        const openingFloat = parseDecimal(String(data.get("float")), 2);
        if (openingFloat === null) throw new Error("Enter an amount like 1250 or 1250.50");
        // Reload even after an error: the drawer may have opened although the answer got lost.
        await api("POST", "/shift/open", { openingFloat }).finally(onOpen);
      }}>
        <Field label={t("Starting cash")} name="float" inputMode="decimal" required autoFocus dir="ltr" />
      </Form>
    </section>
  );
}

function Till({ me, extra: Extra }: { me: Me; extra?: SaleExtra | undefined }) {
  const { t } = useLang();
  const toast = useToast();
  const { settings, reload: reloadSettings } = useSettings();
  const items = useLoad<Item[]>("/items");
  const [lines, setLines] = useState<Line[]>([]);
  const [extra, setExtra] = useState<unknown>(null);
  const kick = useDrawerKick();
  const [discountText, setDiscountText] = useState("");
  const [paying, setPaying] = useState(false);
  const [done, setDone] = useState<{ sale: Sale; earlier: boolean }>();
  const saleId = useRef(newId());
  /** True once a payment was sent and no clear answer came back, so this bill may already be saved. */
  const unsure = useRef(false);
  const searchBox = useRef<HTMLInputElement>(null);

  // Prices can change while a bill is open; always show the latest the server sent.
  const current = useMemo(() => {
    const byId = new Map(items.data?.map((i) => [i.id, i]));
    return lines.map((l) => ({ ...l, item: byId.get(l.item.id) ?? l.item }));
  }, [lines, items.data]);

  const discount = discountText.trim() === "" ? 0 : parseDecimal(discountText, 2);
  const cart = current.map((l) => ({ price: l.item.price, qty: l.qty, taxRate: l.item.taxRate }));
  const price = (off: number) => {
    try { return priceCart(cart, off, settings.pricesIncludeTax); } catch { return undefined; }
  };
  const subtotal = price(0)?.subtotal ?? 0;
  const discountProblem = discount === null || discount > subtotal ? "Enter a discount no larger than the bill"
    : discountNeedsManager(discount, subtotal) && !can(me, "sales.discount") ? "A discount this large needs a manager" : null;
  const fits = price(discountProblem ? 0 : discount!);
  const priced = fits ?? { ...priceCart([], 0, true), lines: cart.map(() => ({ subtotal: 0 })) };
  const problem = fits ? discountProblem : "This bill is too large. Check the quantities.";
  const ready = current.length > 0 && !problem && current.every((l) => l.qty > 0);

  const add = (item: Item) => {
    setLines((now) => now.some((l) => l.item.id === item.id)
      ? now.map((l) => (l.item.id === item.id ? { ...l, qty: l.qty + 1000, typed: formatDecimal(l.qty + 1000, 3) } : l))
      : [...now, { item, qty: 1000, typed: "1" }]);
  };
  // A barcode scanned into this box reads as a huge number: show it as a mistake, don't try to price it.
  const setQty = (id: string, typed: string) => {
    const typedQty = parseDecimal(typed, 3) ?? 0;
    const qty = typedQty > MAX_QTY ? 0 : typedQty;
    setLines((now) => now.map((l) => (l.item.id === id ? { ...l, typed, qty } : l)));
  };

  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      if (paying || done) return;
      if (e.key === "F9" && ready) { e.preventDefault(); setPaying(true); }
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, [paying, done, ready]);

  // An emptied bill keeps nothing for the next customer, however it was emptied.
  useEffect(() => {
    if (lines.length > 0) return;
    setDiscountText("");
    setExtra(null);
  }, [lines.length]);

  const startOver = () => {
    saleId.current = newId();
    unsure.current = false;
    setLines([]);
    searchBox.current?.focus();
  };
  const finish = (sale: Sale, earlier: boolean) => {
    setPaying(false);
    if (!earlier) kick(sale);
    setDone({ sale, earlier });
    startOver();
    void items.reload();
  };
  const clear = async () => {
    if (unsure.current) {
      try {
        finish(await api<Sale>("GET", `/sales/${saleId.current}`), true);
        return;
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) { toast(t((e as Error).message)); return; }
      }
    }
    startOver();
  };

  return (
    <div className="till">
      <Shelf items={items} me={me} onPick={add} searchBox={searchBox} />

      <section className="bill ledger" aria-label={t("Bill")}>
        {current.length === 0 ? <p className="quiet empty">{t("The bill is empty. Scan or pick an item to start.")}</p> : (
          <ul className="lines">{current.map((l, i) => (
            <li key={l.item.id}>
              <input dir="ltr" inputMode="decimal" className="num" value={l.typed} aria-label={t("Quantity of {name}", { name: l.item.name })}
                aria-invalid={l.qty === 0} onChange={(e) => setQty(l.item.id, e.target.value)} onFocus={(e) => e.target.select()} />
              <span className="what"><bdi>{l.item.name}</bdi><small><bdi dir="ltr" className="num">{formatDecimal(l.item.price, 2)} / {l.item.unit}</bdi></small></span>
              <Money value={priced.lines[i]!.subtotal} />
              <button type="button" className="plain" aria-label={t("Remove {name}", { name: l.item.name })}
                onClick={() => setLines((now) => now.filter((x) => x.item.id !== l.item.id))}>×</button>
            </li>
          ))}</ul>
        )}
        <div className="sum">
          <dl>
            {(priced.discount > 0 || priced.tax > 0) && <div><dt>{t("Subtotal")}</dt><dd><Money value={priced.subtotal} /></dd></div>}
            <div>
              <dt><label htmlFor="discount">{t("Discount")}</label></dt>
              <dd><input id="discount" dir="ltr" inputMode="decimal" className="num" placeholder="0" value={discountText} disabled={current.length === 0}
                aria-invalid={!!discountProblem} aria-describedby="discount-problem" onChange={(e) => setDiscountText(e.target.value)} /></dd>
            </div>
            {priced.tax > 0 && <div><dt>{t(settings.pricesIncludeTax ? "Tax included" : "Tax")}</dt><dd><Money value={priced.tax} /></dd></div>}
            <div className="total"><dt>{t("Total")}</dt><dd aria-live="polite"><Money value={priced.total} /></dd></div>
          </dl>
          <p id="discount-problem" className="short" role="alert">{current.length > 0 && problem && t(problem)}</p>
          {Extra && current.length > 0 && <Extra lines={current} value={extra} onChange={setExtra} />}
          <button type="button" className="pay" disabled={!ready} onClick={() => setPaying(true)}>{t("Take payment")} (F9)</button>
          {current.length > 0 && <button type="button" className="plain" onClick={() => void clear()}>{t("Clear bill")}</button>}
        </div>
      </section>

      {paying && (
        <PayDialog total={priced.total} onClose={() => { setPaying(false); searchBox.current?.focus(); }} onPay={async (paid) => {
          try {
            finish(await api<Sale>("POST", "/sales", {
              id: saleId.current, lines: current.map((l) => ({ itemId: l.item.id, qty: l.qty })),
              discount: priced.discount, expectedTotal: priced.total, extra, ...paid,
            }), false);
          } catch (e) {
            if (!(e instanceof ApiError)) throw e;
            if (e.code === "id_reused") {
              // The first try was saved after all, and the bill was changed since. Show what was really charged.
              finish(await api<Sale>("GET", `/sales/${saleId.current}`), true);
              return;
            }
            if (e.status === 0 || e.status >= 500) unsure.current = true;
            if (e.code === "price_changed" || e.code === "item_gone") await Promise.all([items.reload(), reloadSettings()]);
            throw e;
          }
        }} />
      )}
      {done && (
        <SaleDone {...done} onClose={() => { setDone(undefined); searchBox.current?.focus(); }} />
      )}
    </div>
  );
}

/** The things to sell: search or scan, pick a category, press one to add it. F2 goes back to the search box. */
export function Shelf({ items, me, onPick, searchBox }: {
  items: ReturnType<typeof useLoad<Item[]>>; me: Me; onPick: (item: Item) => void; searchBox: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useLang();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const categories = useMemo(() => [...new Set(items.data?.map((i) => i.category).filter(Boolean))].toSorted(), [items.data]);
  const found = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    // Typing searches everything, so a barcode works whichever category is open.
    return (items.data ?? []).filter((i) => {
      const text = `${i.name} ${i.alias} ${i.barcode ?? ""}`.toLowerCase();
      return words.length > 0 ? words.every((w) => text.includes(w)) : !category || i.category === category;
    });
  }, [items.data, search, category]);
  const pick = (item: Item) => { onPick(item); setSearch(""); };
  // A scanner types the barcode and presses Enter.
  const enter = () => {
    const text = search.trim();
    if (!text) return;
    const exact = items.data?.find((i) => i.barcode === text);
    if (exact) pick(exact);
    else if (found.length === 1) pick(found[0]!);
    else if (found.length === 0) { toast(t("Nothing matches {text}", { text })); searchBox.current?.select(); }
  };
  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      if (e.key !== "F2" || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      searchBox.current?.focus();
      searchBox.current?.select();
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, [searchBox]);

  return (
    <section className="shelf" aria-label={t("Items")}>
      <input ref={searchBox} type="search" className="search" autoFocus autoComplete="off" value={search}
        aria-label={t("Scan a barcode or type a name")} placeholder={`${t("Scan a barcode or type a name")} (F2)`}
        onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); enter(); } }} />
      {categories.length > 1 && (
        <div className="chips" role="group" aria-label={t("Category")}>
          {["", ...categories].map((c) => <button key={c} type="button" aria-pressed={c === category} onClick={() => setCategory(c)}>{c ? <bdi>{c}</bdi> : t("All")}</button>)}
        </div>
      )}
      <Loaded from={items}>{(all) => all.length === 0 ? (
        <p className="quiet">{t(can(me, "items.write") ? "No items yet. Add what you sell on the Items page." : "No items yet. Ask a manager to add them.")}</p>
      ) : found.length === 0 ? <p className="quiet">{t("Nothing matches {text}", { text: search })}</p> : (
        <>
          <ul className="goods">{found.slice(0, SHOWN).map((i) => (
            <li key={i.id}><button type="button" onClick={() => pick(i)}>
              <bdi>{i.name}{i.alias && <small> {i.alias}</small>}</bdi>
              <span><bdi dir="ltr"><Money value={i.price} /> <small>/ {i.unit}</small></bdi></span>
            </button></li>
          ))}</ul>
          {found.length > SHOWN && <p className="quiet">{t("Showing {n} of {all}. Type to find the rest.", { n: SHOWN, all: found.length })}</p>}
        </>
      )}</Loaded>
    </section>
  );
}
