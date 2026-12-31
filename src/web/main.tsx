import "@fontsource-variable/bricolage-grotesque/standard.css";
import "./styles.css";
import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type State } from "./api";
import { Mark } from "./ui";
import { Bench } from "./views/Bench";
import { Card } from "./views/Card";
import { Inbox } from "./views/Inbox";
import { Plan } from "./views/Plan";
import { Study } from "./views/Study";

type Route = { view: "inbox"; mail?: string } | { view: "card"; id: string } | { view: "plan"; id: string } | { view: "benchmark" } | { view: "test" };

function parse(hash: string): Route {
  const [, view, id] = hash.split("/");
  if (view === "plan" && id) return { view: "plan", id };
  if (view === "sign" && id) return { view: "card", id };
  if (view === "benchmark") return { view: "benchmark" };
  if (view === "test") return { view: "test" };
  return view === "mail" && id ? { view: "inbox", mail: id } : { view: "inbox" };
}

function App() {
  const [route, setRoute] = useState<Route>(() => parse(location.hash));
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(() => {
    api.state().then(setState, (e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    const onHash = () => {
      setRoute(parse(location.hash));
      scrollTo(0, 0);
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  useEffect(refresh, [refresh, route]);

  return (
    <>
      <a className="skip" href="#main" onClick={(e) => (e.preventDefault(), document.getElementById("main")?.focus())}>
        Skip to content
      </a>
      <header className="top">
        <a className="brand" href="#/">
          <Mark />
          Countersign
        </a>
        <nav aria-label="Views">
          <a href="#/" aria-current={route.view !== "benchmark" && route.view !== "test" ? "page" : undefined}>
            Inbox
          </a>
          <a href="#/benchmark" aria-current={route.view === "benchmark" ? "page" : undefined}>
            Benchmark
          </a>
          <a href="#/test" aria-current={route.view === "test" ? "page" : undefined}>
            Test yourself
          </a>
        </nav>
        {state && route.view !== "test" && (
          <p className="mode">
            {state.mode === "live"
              ? `${state.model} is connected. Sample proposals are scripted until you ask it.`
              : "Scripted sample agent. No model is running."}
          </p>
        )}
      </header>
      <main id="main" tabIndex={-1}>
        {error && <p className="error" role="alert">{error}</p>}
        {state?.notice && <p className="note" role="status">{state.notice}</p>}
        {state && !state.saved && (
          <p className="note" role="status">
            This inbox cannot be saved right now, so nothing will run until it can.
          </p>
        )}
        {route.view === "benchmark" ? (
          <Bench />
        ) : route.view === "test" ? (
          <Study />
        ) : route.view === "plan" ? (
          <Plan key={route.id} id={route.id} state={state} />
        ) : route.view === "card" ? (
          <Card key={route.id} id={route.id} state={state} />
        ) : (
          <Inbox state={state} selected={route.mail} refresh={refresh} />
        )}
      </main>
      <footer>
        <p>Every person, company, file and account here is invented sample data.</p>
        <p>Copyright 2026 Bytes2Pro. Apache-2.0.</p>
      </footer>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
