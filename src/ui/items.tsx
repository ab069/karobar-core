import { useMemo, useRef, useState, type ReactNode } from "react";
import { formatDecimal, parseCsv, parseDecimal, type Branch, type Item, type Me } from "../shared/index.ts";
import { Select } from "./customers.tsx";
import { api, ApiError, Dialog, edited, Field, Form, Loaded, Money, newId, readMoney, useLang, useLoad, useToast } from "./kit.tsx";

type Open = { kind: "edit" | "count"; item: Item } | { kind: "receive" | "transfer"; item: Item; id: string } | { kind: "new" | "import" };

/**
 * What a product adds to the items screen. Each `save` replaces the usual one, so both parts land in one transaction.
 * For an item that exists, `body` holds only what was changed. Do the same with your own fields, using `edited`.
 */
export interface ItemExtras {
  /** After a spreadsheet was imported, for what your product keeps about each item. */
  imported?: () => void;
  fields: (item?: Item) => ReactNode;
  save: (data: FormData, body: Record<string, unknown>, item?: Item) => Promise<unknown>;
  /** More to ask for when goods arrive, such as a batch number. */
  receive?: { fields: ReactNode; save: (data: FormData, body: Record<string, unknown>, item: Item) => Promise<unknown> };
}

export function readNumber(data: FormData, name: string): number {
  const n = parseDecimal(String(data.get(name)) || "0", 3);
  if (n === null) throw new Error("Enter a number like 12 or 1.250");
  return n;
}

export function ItemsScreen({ me, extras, title }: { me: Me; extras?: ItemExtras; title?: string }) {
  const { t } = useLang();
  const branches = useLoad<Branch[]>("/branches");
  const elsewhere = (branches.data?.filter((b) => b.active).length ?? 0) > 1;
  const items = useLoad<Item[]>("/items?all=1");
  const [search, setSearch] = useState("");
  const [low, setLow] = useState(false);
  const [open, setOpen] = useState<Open>();
  const rows = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return (items.data ?? []).filter((i) => (!low || isLow(i)) && words.every((w) => `${i.name} ${i.alias} ${i.barcode ?? ""} ${i.category}`.toLowerCase().includes(w)));
  }, [items.data, search, low]);
  // Reload on every close: a save may have worked although its answer got lost.
  const close = () => { setOpen(undefined); void items.reload(); };

  return (
    <section>
      <div className="title"><h1>{title ?? t("Items")}</h1><div className="actions">
        <button type="button" onClick={() => setOpen({ kind: "import" })}>{t("Import a spreadsheet")}</button>
        <button type="button" className="primary" onClick={() => setOpen({ kind: "new" })}>{t("Add item")}</button></div></div>
      <div className="filters">
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t("Find an item")} placeholder={t("Find an item")} />
        <label className="check"><input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} />{t("Running low only")}</label>
      </div>
      <Loaded from={items}>{(all) => rows.length === 0 ? <p className="quiet">{t(all.length === 0 ? "Add your first item to start selling." : "No items match.")}</p> : (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Item")}</th><th className="end">{t("Price")}</th><th className="end">{t("Cost")}</th><th className="end">{t("In stock")}</th><th>{t("Update stock")}</th></tr></thead>
          <tbody>{rows.map((i) => (
            <tr key={i.id}>
              <td><button type="button" className="link" onClick={() => setOpen({ kind: "edit", item: i })}><bdi>{i.name}</bdi></button> {!i.active && <span className="tag">{t("Not sold")}</span>}</td>
              <td className="end"><Money value={i.price} /></td>
              <td className="end"><Money value={i.cost ?? 0} /></td>
              <td className="end">{i.trackStock ? <><bdi dir="ltr" className="num">{formatDecimal(i.stock, 3)} {i.unit}</bdi> {isLow(i) && <span className="tag">{t("Low")}</span>}</> : <span className="quiet">{t("Service")}</span>}</td>
              <td>{i.trackStock && <div className="pair">
                <button type="button" onClick={() => setOpen({ kind: "receive", item: i, id: newId() })} aria-label={t("Receive {name}", { name: i.name })}>{t("Receive")}</button>
                <button type="button" onClick={() => setOpen({ kind: "count", item: i })} aria-label={t("Count {name}", { name: i.name })}>{t("Count")}</button>
                {elsewhere && <button type="button" onClick={() => setOpen({ kind: "transfer", item: i, id: newId() })} aria-label={t("Send {name} to another branch", { name: i.name })}>{t("Send")}</button>}
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}</Loaded>

      {(open?.kind === "new" || open?.kind === "edit") && <ItemForm item={open.kind === "edit" ? open.item : undefined} extras={extras} onClose={close} />}
      {open?.kind === "import" && <ImportDialog onClose={() => { close(); extras?.imported?.(); }} />}
      {open?.kind === "transfer" && (
        <Dialog title={t("Send {name} to another branch", { name: open.item.name })} onClose={close}>
          <Form submit={t("Send")} onSubmit={async (data) => {
            try {
              await api("POST", `/items/${open.item.id}/stock`, { kind: "transfer", id: open.id, qty: readNumber(data, "qty"), toBranch: data.get("toBranch"), reason: data.get("reason") });
            } catch (e) {
              if (e instanceof ApiError && e.code === "already_saved") { setOpen({ ...open, id: newId() }); await items.reload(); }
              throw e;
            }
            close();
          }}>
            <Select label={t("To branch")} name="toBranch" options={(branches.data ?? []).filter((b) => b.active && b.id !== me.branchId).map((b) => [b.id, b.name])} />
            <Field label={t("Quantity to send")} name="qty" inputMode="decimal" required autoFocus dir="ltr" />
            <Field label={t("Note")} name="reason" maxLength={200} />
          </Form>
        </Dialog>
      )}
      {open?.kind === "receive" && (
        <Dialog title={t("Receive {name}", { name: open.item.name })} onClose={close}>
          <Form submit={t("Add to stock")} onSubmit={async (data) => {
            const cost = String(data.get("cost")).trim() ? { cost: readMoney(data, "cost") } : {};
            try {
              const body = { kind: "receive", id: open.id, qty: readNumber(data, "qty"), reason: data.get("reason"), ...cost };
              if (extras?.receive) await extras.receive.save(data, body, open.item);
              else await api("POST", `/items/${open.item.id}/stock`, body);
            } catch (e) {
              if (e instanceof ApiError && e.code === "already_saved") { setOpen({ ...open, id: newId() }); await items.reload(); }
              throw e;
            }
            close();
          }}>
            <Field label={t("Quantity received")} name="qty" inputMode="decimal" required autoFocus dir="ltr" />
            {extras?.receive?.fields}
            <Field label={t("Cost for one")} name="cost" inputMode="decimal" dir="ltr" placeholder={formatDecimal(open.item.cost ?? 0, 2)} hint={t("Leave empty if the cost has not changed.")} />
            <Field label={t("Supplier or bill number (optional)")} name="reason" maxLength={200} />
          </Form>
        </Dialog>
      )}
      {open?.kind === "count" && (
        <Dialog title={t("Count {name}", { name: open.item.name })} onClose={close}>
          <Form submit={t("Save count")} onSubmit={async (data) => {
            await api("POST", `/items/${open.item.id}/stock`, { kind: "count", stock: readNumber(data, "stock"), reason: data.get("reason") });
            close();
          }}>
            <Field label={t("How many are on the shelf now")} name="stock" inputMode="decimal" required autoFocus dir="ltr" />
            <Field label={t("Reason")} name="reason" required maxLength={200} />
          </Form>
        </Dialog>
      )}
    </section>
  );
}

const isLow = (i: Item) => i.active && i.trackStock && i.stock <= i.reorderLevel;

function ItemForm({ item, extras, onClose }: { item: Item | undefined; extras: ItemExtras | undefined; onClose: () => void }) {
  const { t } = useLang();
  const id = useRef(newId());
  return (
    <Dialog title={t(item ? "Edit item" : "Add item")} onClose={onClose}>
      <Form submit={t("Save")} onSubmit={async (data) => {
        const fields = {
          name: data.get("name"), alias: data.get("alias"), barcode: data.get("barcode"), unit: data.get("unit"), category: data.get("category"), trackStock: data.has("trackStock"),
          price: readMoney(data, "price"), cost: String(data.get("cost")).trim() ? readMoney(data, "cost") : 0,
          taxRate: readNumber(data, "taxRate"), reorderLevel: readNumber(data, "reorderLevel"),
        };
        const body = item ? edited(item, { ...fields, active: data.has("active") }) : { id: id.current, ...fields, stock: readNumber(data, "stock") };
        if (extras) await extras.save(data, body, item);
        else if (item) await api("PATCH", `/items/${item.id}`, body);
        else await api("POST", "/items", body);
        onClose();
      }}>
        <Field label={t("Name")} name="name" defaultValue={item?.name} required maxLength={120} autoFocus />
        <Field label={t("Other name (optional)")} name="alias" defaultValue={item?.alias} maxLength={120} hint={t("Search finds this too.")} />
        <Field label={t("Barcode (optional)")} name="barcode" defaultValue={item?.barcode ?? ""} maxLength={64} dir="ltr"
          onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} />
        {extras?.fields(item)}
        <div className="pair">
          <Field label={t("Price")} name="price" defaultValue={item && formatDecimal(item.price, 2)} inputMode="decimal" required dir="ltr" />
          <Field label={t("Cost")} name="cost" defaultValue={item && formatDecimal(item.cost ?? 0, 2)} inputMode="decimal" dir="ltr" />
        </div>
        <div className="pair">
          <Field label={t("Sold by")} name="unit" defaultValue={item?.unit ?? "pc"} required maxLength={12} hint={t("pc, kg, litre")} />
          <Field label={t("Tax %")} name="taxRate" defaultValue={item ? formatDecimal(item.taxRate, 3) : "0"} inputMode="decimal" dir="ltr" />
        </div>
        <div className="pair">
          {!item && <Field label={t("In stock now")} name="stock" defaultValue="0" inputMode="decimal" dir="ltr" />}
          <Field label={t("Warn when down to")} name="reorderLevel" defaultValue={item ? formatDecimal(item.reorderLevel, 3) : "0"} inputMode="decimal" dir="ltr" />
        </div>
        <Field label={t("Category")} name="category" defaultValue={item?.category} maxLength={60} />
        <label className="check"><input type="checkbox" name="trackStock" defaultChecked={item?.trackStock ?? true} />{t("Count the stock of this")}</label>
        {item && <label className="check"><input type="checkbox" name="active" defaultChecked={item.active} />{t("Still sold")}</label>}
      </Form>
    </Dialog>
  );
}

const importColumns = {
  name: { title: "Name" }, alias: { title: "Other name" }, barcode: { title: "Barcode" }, price: { title: "Price", scale: 2 }, cost: { title: "Cost", scale: 2 },
  stock: { title: "Stock", scale: 3 }, unit: { title: "Unit" }, category: { title: "Category" }, taxRate: { title: "Tax", scale: 3 }, reorderLevel: { title: "Low at", scale: 3 },
} satisfies Record<string, { title: string; scale?: number }>;

/**
 * Turns a spreadsheet saved as CSV into items, or says which row is wrong. The first row names the columns,
 * in any order. An empty cell is left out, so it can't erase what the shop already has.
 */
export function readItemsCsv(text: string): Record<string, unknown>[] {
  const [head = [], ...rows] = parseCsv(text);
  const titles = head.map((h) => h.trim().toLowerCase().replace(/ %$/, ""));
  const columns = Object.entries(importColumns as Record<string, { title: string; scale?: number }>)
    .map(([key, column]) => ({ key, ...column, at: titles.indexOf(column.title.toLowerCase()) })).filter((c) => c.at >= 0);
  if (!["name", "price"].every((k) => columns.some((c) => c.key === k))) throw new Error("The first row must name the columns, and include Name and Price");
  return rows.map((row, i) => Object.fromEntries([["id", newId()], ...columns.flatMap(({ key, title, scale, at }) => {
    const cell = (row[at] ?? "").trim();
    if (!cell) {
      if (key === "name" || key === "price") throw new Error(`Row ${i + 1}: ${title}: –`);
      return [];
    }
    const value = scale === undefined ? cell : parseDecimal(cell, scale);
    if (value === null) throw new Error(`Row ${i + 1}: ${title}: ${cell}`);
    return [[key, value]];
  })]));
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const { t } = useLang();
  const toast = useToast();
  const [rows, setRows] = useState<Record<string, unknown>[]>();
  const [problem, setProblem] = useState("");
  return (
    <Dialog title={t("Import a spreadsheet")} onClose={onClose}>
      <p>{t("Save your spreadsheet as CSV. The first row names the columns. Name and Price are needed, the rest are optional.")}</p>
      <p className="num" dir="ltr">{Object.values(importColumns).map((c) => c.title).join(", ")}</p>
      <p className="hint">{t("Items whose barcode is already here get the columns in your file. Their stock is left alone.")}</p>
      <Form submit={rows ? t("Import {n} items", { n: rows.length }) : t("Import")} onSubmit={async () => {
        if (!rows?.length) throw new Error("Choose a file with at least one item in it");
        const done = await api<{ added: number; updated: number }>("POST", "/items/import", { items: rows });
        toast(t("Added {added}, updated {updated}", done));
        onClose();
      }}>
        <Field label={t("CSV file")} type="file" accept=".csv,text/csv" required onChange={async (e) => {
          setRows(undefined);
          setProblem("");
          try { setRows(readItemsCsv(await e.target.files![0]!.text())); } catch (error) { setProblem((error as Error).message); }
        }} />
        {problem && <p className="short" role="alert">{t(problem)}</p>}
      </Form>
    </Dialog>
  );
}
