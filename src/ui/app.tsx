import { useCallback, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { can, type Me, type Permission, type Settings } from "../shared/index.ts";
import {
  api, ApiError, Catch, Field, Form, LangProvider, Problem, SettingsContext, ToastProvider, useLang, useToast,
} from "./kit.tsx";

export interface Page { id: string; label: string; needs: Permission; screen: ComponentType<{ me: Me }> }

/** Stands in front of the Sign out button. Nobody is signed out until it calls `go`, which throws if the server can't be reached. */
export type SignOut = (go: () => Promise<void>) => Promise<void>;

/** The frame around every product: sign-in, language, navigation, and the pages this person may open. */
export function App({ product, pages, phrases, labels, signOut }: {
  product: string; pages: Page[]; phrases?: Record<string, string>; labels?: Record<string, string>; signOut?: SignOut;
}) {
  return (
    <LangProvider {...(phrases ? { phrases } : {})} {...(labels ? { labels } : {})}>
      <ToastProvider><Gate product={product} pages={pages} signOut={signOut ?? ((go) => go())} /></ToastProvider>
    </LangProvider>
  );
}

function LanguageSwitch() {
  const { lang, setLang } = useLang();
  return lang === "en"
    ? <button type="button" className="plain" lang="ur" onClick={() => setLang("ur")}>اردو</button>
    : <button type="button" className="plain" lang="en" onClick={() => setLang("en")}>English</button>;
}

/** The tabs of one browser share one sign-in, so they are signed out together. */
const tabs = new BroadcastChannel("karobar:signed-out");

function Gate({ product, pages, signOut }: { product: string; pages: Page[]; signOut: SignOut }) {
  const { t } = useLang();
  const [state, setState] = useState<{ me: Me; settings: Settings } | "signed-out" | Error>();

  const load = useCallback(async () => {
    try {
      const [me, settings] = await Promise.all([api<Me>("GET", "/me"), api<Settings>("GET", "/settings")]);
      setState({ me, settings });
    } catch (e) {
      // A failed refresh keeps the screen that is open, with whatever is half done on it.
      setState((now) => e instanceof ApiError && e.status === 401 ? "signed-out"
        : now && typeof now === "object" && "me" in now ? now : (e as Error));
    }
  }, []);
  useEffect(() => {
    void load();
    const signedOut = () => setState("signed-out");
    window.addEventListener("karobar:signed-out", signedOut);
    tabs.addEventListener("message", signedOut);
    return () => {
      window.removeEventListener("karobar:signed-out", signedOut);
      tabs.removeEventListener("message", signedOut);
    };
  }, [load]);

  if (!state) return <p className="quiet center" role="status">{t("Loading")}</p>;
  if (state instanceof Error) return <main className="center"><Problem error={state} retry={load} /></main>;
  if (state === "signed-out") return <SignIn product={product} onDone={load} />;
  return (
    <SettingsContext value={{ settings: state.settings, reload: load }}>
      <Frame me={state.me} pages={pages.filter((p) => can(state.me, p.needs))} onSignOut={() => signOut(async () => {
        await api("POST", "/logout");
        tabs.postMessage(null);
        setState("signed-out");
      })} />
    </SettingsContext>
  );
}

function SignIn({ product, onDone }: { product: string; onDone: () => Promise<void> }) {
  const { t } = useLang();
  return (
    <main className="sign-in">
      <div className="ledger">
        <h1>{product}</h1>
        <Form submit={t("Sign in")} onSubmit={async (data) => {
          await api("POST", "/login", { code: data.get("code"), secret: data.get("secret") });
          await onDone();
        }}>
          <Field label={t("Staff code")} name="code" autoComplete="username" autoCapitalize="none" required autoFocus dir="ltr" />
          <Field label={t("PIN")} name="secret" type="password" autoComplete="current-password" required dir="ltr" />
        </Form>
      </div>
      <LanguageSwitch />
    </main>
  );
}

function useHash(): string {
  const [hash, setHash] = useState(location.hash.slice(1));
  useEffect(() => {
    const change = () => setHash(location.hash.slice(1));
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  return hash;
}

function Frame({ me, pages, onSignOut }: { me: Me; pages: Page[]; onSignOut: () => Promise<void> }) {
  const { t } = useLang();
  const toast = useToast();
  const hash = useHash();
  const page = pages.find((p) => p.id === hash) ?? pages[0]!;
  const broken: ReactNode = (
    <div className="problem" role="alert">
      <p>{t("This screen stopped working. Nothing you saved is lost.")}</p>
      <button type="button" onClick={() => location.reload()}>{t("Reload")}</button>
    </div>
  );
  return (
    <div className="frame">
      <header className="bar">
        <nav aria-label={t("Pages")}>
          {pages.map((p) => <a key={p.id} href={`#${p.id}`} aria-current={p === page ? "page" : undefined}>{t(p.label)}</a>)}
        </nav>
        <div className="who">
          <span><bdi>{me.name}</bdi></span>
          <LanguageSwitch />
          <button type="button" className="plain" onClick={() => onSignOut().catch((e: Error) => toast(t(e.message)))}>{t("Sign out")}</button>
        </div>
      </header>
      <main><Catch key={page.id} message={broken}><page.screen me={me} /></Catch></main>
    </div>
  );
}
