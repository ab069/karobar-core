import { useCallback, useMemo } from "react";
import { formatDecimal, type Sale } from "../shared/index.ts";
import { api, useLang, useMoney, useSettings, useWhen } from "./kit.tsx";

/** One line on the paper: text at the start, at the end, both, or in the middle. "rule" draws a line. */
export type TicketRow = "rule" | { start?: string; end?: string; center?: string; big?: boolean; bold?: boolean };

/** Keeps an amount readable left to right inside Urdu. */
const ltr = (text: string) => `\u2066${text}\u2069`;

/** Draws the rows as a black and white picture and packs it into bits, one byte for eight dots. */
async function drawTicket(rows: TicketRow[], dots: number, rtl: boolean): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  let pen = canvas.getContext("2d", { willReadFrequently: true })!;
  const fontOf = (row: { big?: boolean; bold?: boolean }) =>
    `${row.bold || row.big ? 700 : 500} ${row.big ? 40 : 25}px "Archivo Variable", "Noto Nastaliq Urdu", sans-serif`;
  const text = rows.map((r) => (r === "rule" ? "" : `${r.start ?? ""}${r.end ?? ""}${r.center ?? ""}`)).join("");
  await Promise.all([500, 700].map((weight) => document.fonts.load(`${weight} 25px "Archivo Variable"`, text)));
  await Promise.all([400, 700].map((weight) => document.fonts.load(`${weight} 25px "Noto Nastaliq Urdu"`, text)));

  const wrap = (words: string, room: number) => {
    const lines = [""];
    for (const word of words.split(" ")) {
      const longer = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
      if (pen.measureText(longer).width <= room || !lines.at(-1)) lines[lines.length - 1] = longer;
      else lines.push(word);
    }
    return lines;
  };
  // First work out where everything goes, then draw it on a canvas of the right height.
  const marks: { text: string; x: number; y: number; align: CanvasTextAlign; font: string }[] = [];
  const rules: number[] = [];
  let y = 8;
  for (const row of rows) {
    if (row === "rule") { rules.push(y + 8); y += 18; continue; }
    const font = fontOf(row);
    pen.font = font;
    const tall = (row.big ? 40 : 25) * (rtl ? 2.6 : 1.4);
    const endWidth = row.end ? pen.measureText(row.end).width + 16 : 0;
    const lines = wrap(row.center ?? row.start ?? "", dots - endWidth);
    const [near, far]: [number, number] = rtl ? [dots, 0] : [0, dots];
    lines.forEach((line, i) => marks.push({ text: line, x: row.center === undefined ? near : dots / 2, y: y + tall * (i + 0.7), align: row.center === undefined ? "start" : "center", font }));
    if (row.end) marks.push({ text: row.end, x: far, y: y + tall * (lines.length - 0.3), align: "end", font });
    y += tall * lines.length;
  }
  canvas.width = dots;
  canvas.height = Math.ceil(y + 8);
  pen = canvas.getContext("2d", { willReadFrequently: true })!;
  pen.fillStyle = "#fff";
  pen.fillRect(0, 0, dots, canvas.height);
  pen.fillStyle = "#000";
  pen.direction = rtl ? "rtl" : "ltr";
  for (const at of rules) pen.fillRect(0, at, dots, 2);
  for (const mark of marks) { pen.font = mark.font; pen.textAlign = mark.align; pen.fillText(mark.text, mark.x, mark.y); }

  const { data } = pen.getImageData(0, 0, dots, canvas.height);
  const bits = new Uint8Array((dots / 8) * canvas.height);
  for (let i = 0; i < data.length / 4; i++) if (data[i * 4]! < 150) bits[i >> 3]! |= 0x80 >> (i & 7);
  return bits;
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/** The shop's receipt printer. `ready` is false when none is set up; print through the browser then. */
export function usePrinter() {
  const { printerHost, printerDots } = useSettings().settings;
  const { lang } = useLang();
  return useMemo(() => ({
    ready: printerHost !== "",
    print: async (rows: TicketRow[], openDrawer = false) =>
      api("POST", "/print", { picture: toBase64(await drawTicket(rows, printerDots, lang === "ur")), openDrawer }),
    openDrawer: () => api("POST", "/print", { openDrawer: true }),
  }), [printerHost, printerDots, lang]);
}

/** A sale as rows for the receipt printer. */
export function useReceiptRows() {
  const { t } = useLang();
  const { settings } = useSettings();
  const money = useMoney();
  const when = useWhen();
  return useCallback((sale: Sale): TicketRow[] => {
    const taxOnTop = sale.total !== sale.subtotal - sale.discount;
    const change = sale.payments.reduce((n, p) => n + p.tendered - p.amount, 0);
    return [
      { center: settings.shopName, big: true },
      ...[settings.address, settings.phone, settings.taxNo && `${t("Tax no.")} ${settings.taxNo}`].filter(Boolean).map((center) => ({ center })),
      { start: ltr(`#${sale.number}`), end: ltr(when.full(sale.at)) },
      ...(sale.note ? [{ start: sale.note }] : []),
      ...(sale.customerName ? [{ start: sale.customerName }] : []),
      ...(sale.refundOf ? [{ center: t("Refund for an earlier sale"), bold: true }] : []),
      "rule",
      ...sale.lines.flatMap((l) => [
        { start: l.itemId ? l.name : t(l.name), bold: true },
        { start: ltr(`${formatDecimal(l.qty, 3)} ${l.unit} × ${formatDecimal(l.unitPrice, 2)}`), end: ltr(formatDecimal(l.subtotal, 2)) },
      ]),
      "rule",
      ...(sale.discount !== 0 ? [{ start: t("Discount"), end: ltr(money(-sale.discount)) }] : []),
      ...(sale.tax !== 0 ? [{ start: t(taxOnTop ? "Tax" : "Tax included"), end: ltr(money(sale.tax)) }] : []),
      { start: t("Total"), end: ltr(money(sale.total)), big: true },
      ...sale.payments.map((p) => ({ start: t(p.method), end: ltr(money(p.tendered)) })),
      ...(change > 0 ? [{ start: t("Change"), end: ltr(money(change)) }] : []),
      "rule",
      { center: t("Served by {name}", { name: sale.staffName }) },
      ...(settings.receiptFooter ? [{ center: settings.receiptFooter }] : []),
    ];
  }, [t, settings, money, when]);
}
