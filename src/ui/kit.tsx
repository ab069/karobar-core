import {
  Component, createContext, use, useCallback, useEffect, useId, useMemo, useRef, useState,
  type ComponentProps, type FormEvent, type ReactNode,
} from "react";
import { formatDecimal, type Settings } from "../shared/index.ts";
import { english, urdu } from "./phrases.ts";

// ---- Talking to the server

/** A random UUID. crypto.randomUUID() is missing when the shop's tablets use plain http. */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(method: "GET" | "POST" | "PUT" | "PATCH", path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method, signal: AbortSignal.timeout(15_000),
      ...(body === undefined
        ? { headers: { "x-karobar": "1" } }
        : { headers: { "x-karobar": "1", "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, "offline", "Can't reach the shop server. Check the network and try again.");
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return data as T;
  if (res.status === 401 && data?.code === "signed_out") window.dispatchEvent(new Event("karobar:signed-out"));
  throw new ApiError(res.status, data?.code ?? "server_error", data?.message ?? "Something went wrong on the server. Nothing was saved.");
}

/** Loads a path and keeps the last good answer on screen while reloading. */
export function useLoad<T>(path: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const turn = ++latest.current;
    try {
      const next = await api<T>("GET", path);
      if (turn === latest.current) { setData(next); setError(undefined); }
    } catch (e) {
      if (turn === latest.current) setError(e as Error);
    }
  }, [path]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, reload };
}

// ---- Language

export type Lang = "en" | "ur";
export type Translate = (text: string, values?: Record<string, string | number>) => string;
const LangContext = createContext<{ lang: Lang; t: Translate; setLang: (lang: Lang) => void } | null>(null);

export function LangProvider({ phrases, children }: { phrases?: Record<string, string>; children: ReactNode }) {
  const [lang, setLang] = useState<Lang>(() => (localStorage.getItem("karobar:lang") === "ur" ? "ur" : "en"));
  useEffect(() => {
    localStorage.setItem("karobar:lang", lang);
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "ur" ? "rtl" : "ltr";
  }, [lang]);
  const value = useMemo(() => {
    const t: Translate = (text, values = {}) => {
      // hasOwn, because text may be something a person typed, such as "constructor".
      const book = (lang === "ur" ? [phrases, urdu] : [english]).find((b) => b && Object.hasOwn(b, text));
      const phrase = book?.[text] ?? text;
      return phrase.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ""));
    };
    return { lang, t, setLang };
  }, [lang, phrases]);
  return <LangContext value={value}>{children}</LangContext>;
}
export function useLang() {
  const value = use(LangContext);
  if (!value) throw new Error("useLang needs a LangProvider");
  return value;
}

// ---- Shop settings, money and dates

export const SettingsContext = createContext<{ settings: Settings; reload: () => Promise<void> } | null>(null);
export function useSettings() {
  const value = use(SettingsContext);
  if (!value) throw new Error("useSettings needs an App");
  return value;
}
export function useMoney() {
  const { currency } = useSettings().settings;
  return useCallback((n: number) => `${n < 0 ? "−" : ""}${currency === "PKR" ? "Rs" : currency} ${formatDecimal(Math.abs(n), 2)}`, [currency]);
}
/** Left-to-right even inside Urdu, so a minus sign or currency never jumps to the wrong end. */
export function Money({ value }: { value: number }) {
  return <bdi dir="ltr" className="num">{useMoney()(value)}</bdi>;
}
export function useWhen() {
  const { timezone } = useSettings().settings;
  return useMemo(() => {
    const full = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: timezone });
    return { full: (at: string) => full.format(new Date(at)), today: () => day.format(new Date()) };
  }, [timezone]);
}

// ---- Messages

const ToastContext = createContext<(text: string) => void>(() => {});
export const useToast = () => use(ToastContext);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ text: string; id: number }>();
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 3_500);
    return () => clearTimeout(timer);
  }, [toast]);
  const show = useCallback((text: string) => setToast({ text, id: Date.now() }), []);
  return (
    <ToastContext value={show}>
      {children}
      <div className="toast-area" role="status">{toast && <p key={toast.id} className="toast">{toast.text}</p>}</div>
    </ToastContext>
  );
}

export function Problem({ error, retry }: { error: Error; retry?: () => void }) {
  const { t } = useLang();
  return (
    <div className="problem" role="alert">
      <p>{t(error.message)}</p>
      {retry && <button type="button" onClick={retry}>{t("Try again")}</button>}
    </div>
  );
}

/** Shows a loaded value, or says why there isn't one yet. */
export function Loaded<T>({ from, children }: { from: ReturnType<typeof useLoad<T>>; children: (data: T) => ReactNode }) {
  const { t } = useLang();
  return (
    <>
      {from.error && <Problem error={from.error} retry={from.reload} />}
      {from.data !== undefined ? children(from.data) : !from.error && <p className="quiet" role="status">{t("Loading")}</p>}
    </>
  );
}

export class Catch extends Component<{ children: ReactNode; message: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? this.props.message : this.props.children; }
}

// ---- Forms and dialogs

export function Field({ label, hint, ...input }: { label: string; hint?: string } & ComponentProps<"input">) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} autoComplete="off" aria-describedby={hint ? `${id}-hint` : undefined} {...input} />
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}

/** A form that shows its own errors and can't be sent twice by a double press. */
export function Form({ onSubmit, submit, children, className = "" }: {
  onSubmit: (data: FormData) => Promise<unknown>; submit: ReactNode; children: ReactNode; className?: string;
}) {
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit(new FormData(event.currentTarget));
    } catch (e) {
      setError(e as Error);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <form className={`form ${className}`} onSubmit={send}>
      {children}
      {error && <Problem error={error} />}
      <button className="primary" aria-busy={busy} disabled={busy}>{submit}</button>
    </form>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useLang();
  const id = useId();
  useEffect(() => { if (!ref.current!.open) ref.current!.showModal(); }, []);
  return (
    <dialog ref={ref} aria-labelledby={id} onClose={onClose}>
      <header>
        <h2 id={id}>{title}</h2>
        <button type="button" className="plain" onClick={() => ref.current!.close()}>{t("Close")}</button>
      </header>
      {children}
    </dialog>
  );
}
