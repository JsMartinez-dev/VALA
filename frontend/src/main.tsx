import { useCallback, useEffect, useRef, useState } from "react";
import { Splash } from "./Splash";
import { createRoot } from "react-dom/client";
import { HashRouter, useLocation, useNavigate } from "react-router-dom";
import { QueryClient } from "@tanstack/react-query";
import { CalendarDays, ChevronDown, ChevronRight, FilePenLine, House, Info, LogOut, Menu, PanelLeftClose, PanelLeftOpen, Plus, Settings as SettingsIcon, SkipForward, Sprout, Trash2, X } from "lucide-react";
import { Brand } from "./Brand";
import { Settings } from "./Settings";
import { useJournalAudio } from "./Playlist";
import { Auth } from "./Access";
import { Drafts } from "./Drafts";
import { Month } from "./Month";
import { ThemeProvider, ThemeToggle } from "./ThemeToggle";
import {
  api,
  flush,
  HttpError,
  months,
  names,
  setOwner,
  sessionChannel,
  type Board,
  type Kind,
} from "./data";
import "./style.css";
import "./journal.css";
const cache = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 0 } },
});
function App() {
  const [user, setUser] = useState<string | null>(),
    [error, err] = useState(""),
    [attempt, retry] = useState(0);
  const [sessionRevision, reviseSession] = useState(0);
  const [entered, setEntered] = useState(false);
  const finish = useCallback(() => setEntered(true), []);
  const generation = useRef(0);
  function lockDiary() {
    generation.current++;
    err("");
    setOwner("");
    cache.clear();
    location.hash = "";
    setUser(null);
    reviseSession((value) => value + 1);
  }
  useEffect(() => {
    sessionChannel?.addEventListener("message", lockDiary);
    window.addEventListener("journal-session-ended", lockDiary);
    return () => {
      sessionChannel?.removeEventListener("message", lockDiary);
      window.removeEventListener("journal-session-ended", lockDiary);
    };
  }, []);
  useEffect(() => {
    const verify = () => {
      if (user && document.visibilityState === "visible") void api("/me").catch(() => {});
    };
    document.addEventListener("visibilitychange", verify);
    return () => document.removeEventListener("visibilitychange", verify);
  }, [user]);
  useEffect(() => {
    const ticket = ++generation.current;
    const signal = AbortSignal.timeout(15000);
    err("");
    api<{ id: string }>("/me", "GET", undefined, "", signal)
      .then(async me => {
        if (generation.current !== ticket) return;
        setOwner(me.id);
        const years = await api<number[]>("/years", "GET", undefined, me.id, signal);
        if (generation.current !== ticket) return;
        cache.setQueryData([me.id, "years"], years);
        setUser(me.id);
      })
      .catch((e) => {
        if (ticket !== generation.current) return;
        setOwner("");
        if (e instanceof HttpError && e.status === 401) setUser(null);
        else err("No se pudo conectar con el diario.");
      });
    return () => { generation.current++; };
  }, [attempt]);
  if (!entered) return <Splash ready={user !== undefined} error={error}
    retry={() => retry(i => i + 1)} finish={finish} />;
  setOwner(user || "");
  return user ? (
    <Journal
      user={user}
      logout={lockDiary}
    />
  ) : (
    <Auth key={sessionRevision} ready={setUser} />
  );
}
function Journal({ user, logout }: { user: string; logout: () => void }) {
  const route = useLocation().pathname,
    navigate = useNavigate();
  const player = useJournalAudio();
  const [collapsed, setCollapsed] = useState(false);
  const [years, setYears] = useState<number[]>([]),
    [boards, setBoards] = useState<any[]>([]),
    [snapshot, setSnapshot] = useState<{ path: string; board: Board }>(),
    [trash, setTrash] = useState<any[]>([]);
  const [menu, setMenu] = useState(false),

    [error, err] = useState(""),
    [refresh, refreshSet] = useState(0),
    [ready, setReady] = useState(false);
  const [, sy, sm, section, id] = route.split("/"),
    y = Number(sy),
    m = Number(sm);
  const base = "/" + y + "/" + m,
    reload = () => refreshSet((i) => i + 1),
    go = (p: string) => {
      navigate(p);
      setMenu(false);
    };
  const warn = (e: unknown) => err(e instanceof Error ? e.message : String(e));
  const boardPath = "/boards" + base + (!section ? "?overview=true" : "");
  const board = snapshot?.path === boardPath ? snapshot.board : undefined;
  useEffect(() => {
    const label = { papelera: "Papelera", borradores: "Borradores", nuevo: "Nuevo año", ajustes: "Ajustes", acerca: "Acerca de" }[sy];
    const part = section === "summary" ? "Resumen" : section === "edit" ? "Editar mes" : names[section as Kind];
    document.title = [part, label || (m && months[m - 1] ? months[m - 1] + " " + y : y || "Mi diario"), "Vala"].filter(Boolean).join(" · ");
  }, [sy, y, m, section]);
  useEffect(() => {
    setMenu(false);

    window.scrollTo(0, 0);
  }, [route]);
  useEffect(() => {
    let live = true;
    cache
      .fetchQuery({
        queryKey: [user, "years"],
        staleTime: refresh === 0 ? Infinity : 0,
        queryFn: () => api<number[]>("/years"),
      })
      .then(async (ys) => {
        if (!live) return;
        setYears(ys);
        setReady(true);
        if (!location.hash && ys.length) {
          const last = localStorage.getItem("last-" + user);
          const now = new Date(),
            current = now.getFullYear();
          const year = last ? Number(last.split("/")[1]) : current;
          const month = last ? Number(last.split("/")[2]) : now.getMonth() + 1;
          const available = ys.includes(year)
            ? await api<any[]>("/years/" + year, "GET", undefined, user)
            : [];
          if (live && !location.hash)
            go(
              available.some((b) => b.month === month && !b.deleted_at)
                ? "/" + year + "/" + month
                : "/" + ys[0],
            );
        }
      })
      .catch(e => { if (live) warn(e); });
    return () => { live = false; };
  }, [user, refresh]);
  useEffect(() => {
    let live = true;
    setBoards([]);
    const load = async () => {
      if (sy === "papelera") {
        const data = await api("/trash");
        if (live) setTrash(data);
        return;
      }
      if (!y) return;
      if (m) {
        const data = await cache.fetchQuery({
          queryKey: [user, boardPath],
          queryFn: () => api<Board>(boardPath, "GET", undefined, user),
        });
        if (live) {
          setSnapshot({path: boardPath, board: data});
          localStorage.setItem("last-" + user, base);
        }
      } else {
        const data = await api("/years/" + y);
        if (live) setBoards(data);
      }
    };
    load().catch((e) => {
      if (live && e instanceof HttpError && e.status === 404 && y) {
        localStorage.removeItem("last-" + user);
        go("/" + y);
      } else if (live) warn(e);
    });
    return () => {
      live = false;
    };
  }, [user, sy, sm, boardPath, refresh]);
  useEffect(() => {
    const sync = () => {
      if (section === "edit" || section === "entry" || id) return;
      flush(user)
        .then(reload)
        .catch(warn);
    };
    sync();
    window.addEventListener("online", sync);
    return () => window.removeEventListener("online", sync);
  }, [user, section, id]);
  const create = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const val = Number(new FormData(e.currentTarget).get("year"));
    try {
      await api("/years/" + val, "POST");
  
      go("/" + val);
      reload();
    } catch (e) {
      warn(e);
    }
  };
  const yearForm = (
    <form className="yearform w-full" onSubmit={create}>
      <label>
        Año
        <input
          autoFocus
          type="number"
          name="year"
          required
          min="1"
          max="9999"
          defaultValue={new Date().getFullYear()}
        />
      </label>
      <div className="row">
        <button>Crear año</button>
        <button
          type="button"
          className="plain"
          onClick={() => go("/")}
        >
          Cancelar
        </button>
      </div>
    </form>
  );
  const restore = async (i: any) => {
    try {
      await api(
        "/trash/" +
          (i.id ? "items/" + i.id : "boards/" + i.year + "/" + i.month),
        "POST",
      );
      reload();
    } catch (e) {
      warn(e);
    }
  };
  const removeForever = async (i: any) => {
    if (!confirm("¿Eliminar definitivamente? Esto no se puede deshacer.")) return;
    try {
      await api(
        "/trash/" +
          (i.id ? "items/" + i.id : "boards/" + i.year + "/" + i.month),
        "DELETE",
      );
      reload();
    } catch (e) {
      warn(e);
    }
  };
  const emptyTrash = async () => {
    if (!confirm("¿Vaciar la papelera definitivamente? Esto no se puede deshacer.")) return;
    try {
      await api("/trash/empty", "POST");
      reload();
    } catch (e) {
      warn(e);
    }
  };
  const inPlayer = !section && !!board?.items.some(i => i.id === player.current?.id);
  return (
    <div className={"layout" + (collapsed ? " collapsed" : "")}>
      <aside className={"sidebar " + (menu ? "shown" : "")} aria-label="Navegación del diario">
        <div className="sidebar-top">
          <button className="icon collapse-action" onClick={() => setCollapsed(true)} aria-label="Contraer barra lateral"><PanelLeftClose /></button>
        </div>
        <Brand />
        <nav aria-label="Mi diario">
          <button className={route === "/" ? "active" : ""} onClick={() => go("/")}><Sprout aria-hidden="true" />Inicio</button>
          <details open className="life-tree"><summary><House />Mi vida<ChevronDown className="tree-arrow" /></summary>
          {years.map(year => (
            <details key={year} open={year === y || undefined} className="year-tree">
              <summary><ChevronRight className="disclosure" /><CalendarDays />{year}</summary>
              <button onClick={() => go("/" + year)}><CalendarDays />Vista anual</button>
              {months.map((name, i) => (
                <button key={name} aria-current={year === y && m === i + 1 ? "page" : undefined}
                  className={year === y && m === i + 1 ? "active" : ""}
                  onClick={() => go("/" + year + "/" + (i + 1))}><CalendarDays />{name}</button>
              ))}
            </details>
          ))}
          </details>
          <button onClick={() => go("/nuevo")}><Plus />Añadir año</button>
        </nav>
        <div className="bottom">
          <button onClick={() => go("/borradores")}><FilePenLine />Borradores</button>
          <button onClick={() => go("/papelera")}><Trash2 />Papelera</button>
          <button onClick={() => go("/ajustes")}><SettingsIcon />Ajustes</button>
          <button onClick={() => go("/acerca")}><Info />Acerca de</button>
          <button onClick={async () => {
            try { await api("/logout", "POST"); logout(); } catch (e) { warn(e); }
          }}><LogOut />Cerrar sesión</button>
        </div>
      </aside>
      <main className="canvas">
        <header className="crumb">
          <button className="mobile plain" aria-label={menu ? "Cerrar menú" : "Abrir menú"} aria-expanded={menu} onClick={() => setMenu(!menu)}>{menu ? <X /> : <Menu />}</button>
          {collapsed && <button className="icon restore-sidebar" aria-label="Mostrar barra lateral" onClick={() => setCollapsed(false)}><PanelLeftOpen /></button>}
          <button className={"plain" + (y ? "" : " crumb-current")} onClick={() => go("/")}><House />Mi vida</button>
          {y > 0 && <><ChevronRight /><button className={"plain" + (m ? "" : " crumb-current")} onClick={() => go("/" + y)}>{y}</button></>}
          {m > 0 && <><ChevronRight /><button className="plain crumb-current" onClick={() => go(base)}>{months[m - 1]}</button></>}
          <ThemeToggle />
        </header>
        {error && (
          <div className="alert" role="alert">
            {error}
            <button
              className="plain"
              aria-label="Cerrar aviso"
              onClick={() => err("")}
            >
              <X />
            </button>
          </div>
        )}
        {sy === "borradores" ? (
          <Drafts user={user} />
        ) : sy === "ajustes" ? (
          <Settings user={user} tab="ajustes" />
        ) : sy === "acerca" ? (
          <Settings user={user} tab="acerca" />
        ) : sy === "nuevo" ? (
          <article className="sheet">
            <h1>Nuevo año</h1>
            {yearForm}
          </article>
        ) : sy === "papelera" ? (
          <article className="sheet">
            <h1>Papelera</h1>
            <p>Puedes recuperar lo que eliminaste durante siete días.</p>
            {trash.length > 0 && (
              <div className="row wrap">
                <button className="light" onClick={emptyTrash}>Vaciar papelera</button>
              </div>
            )}
            {trash.length === 0 && <p className="empty">La papelera está vacía.</p>}
            {trash.map((i) => (
              <div className="entry" key={i.id || i.year + "-" + i.month}>
                <div>
                  <small>
                    {months[i.month - 1]} de {i.year}
                  </small>
                  <h2>
                    {i.content.title ||
                      names[i.kind as Kind] ||
                      "Tablero mensual"}
                  </h2>
                  <small>
                    Disponible hasta el{" "}
                    {new Date(
                      Date.parse(i.deleted_at) + 7 * 86400000,
                    ).toLocaleString("es-CO")}
                  </small>
                </div>
                <button onClick={() => restore(i)}>Restaurar</button>
                <button className="plain" onClick={() => removeForever(i)}>Eliminar definitivamente</button>
              </div>
            ))}
          </article>
        ) : m && y ? (
          board ? (
            <Month
              user={user}
              y={y}
              m={m}
              section={section}
              id={id}
              board={board}
              reload={reload}
              years={years}
              player={player}
              notify={err}
            />
          ) : (
            <p className="sheet">Abriendo mes…</p>
          )
        ) : y ? (
          <>
            <div className="cover" />
            <article className="year">
              <h1>{y}</h1>
              <div className="yeargrid">
                {boards.map((b) => (
                  <button
                    key={b.month}
                    disabled={!!b.deleted_at}
                    onClick={() => go("/" + y + "/" + b.month)}
                  >
                    <strong>{months[b.month - 1]}</strong>
                    {b.deleted_at || b.content.title || b.content.text ? (
                      <small>
                        {b.deleted_at
                          ? "En la papelera"
                          : b.content.title || b.content.text}
                      </small>
                    ) : null}
                  </button>
                ))}
              </div>
            </article>
          </>
        ) : (
          <>
            <div className="cover" />
            <article className="sheet journal-home">
              <h1>Diario</h1>
              {ready &&
                (!years.length ? (
                  <button onClick={() => go("/nuevo")}>Crear primer año</button>
                ) : (
                  <div className="tiles">
                    {years.map((y) => (
                      <button key={y} onClick={() => go("/" + y)}>
                        {y}
                      </button>
                    ))}
                  </div>
                ))}
            </article>
          </>
        )}
      </main>
      {player.current && (
        <div className={"player" + (inPlayer ? " embedded" : "")}>
          <strong>{player.current.content.title || "Mi playlist"}</strong>
          <audio ref={player.audio} key={player.current.id} autoPlay controls src={player.current.content.url}
            onLoadStart={() => { player.setElapsed(0); player.setDuration(0); player.setPlaying(false); }}
            onPlay={() => player.setPlaying(true)} onPause={() => player.setPlaying(false)}
            onTimeUpdate={e => player.setElapsed(e.currentTarget.currentTime)}
            onDurationChange={e => player.setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
            onError={() => { player.setPlaying(false); err("No se pudo reproducir esta canción."); }}
            onEnded={() => { player.setPlaying(false); player.step(1, true); }} />
          <button className="plain" aria-label="Siguiente canción" onClick={() => player.step(1)}><SkipForward /></button>
          <button className="plain" aria-label="Cerrar reproductor" onClick={player.close}><X /></button>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <ThemeProvider>
    <HashRouter>
      <App />
    </HashRouter>
  </ThemeProvider>,
);
