import { useState, type FormEvent } from "react";
import {
  BookOpen, Camera, Check, ChevronLeft, ChevronRight, Heart, Image as ImageIcon,
  Pencil, Play, Sparkles, Sprout, Target, Trash2,
} from "lucide-react";
import { monthFields, type MonthField, api, months, names, notebook, sendDraft, serial, type Content, type Kind, type Board, type Item } from "./data";
import { Compose } from "./Compose";
import { BackButton } from "./BackButton";
import { coverFocusKey, readFocus } from "./coverFocus";
import Magnet from "./Magnet";
import { Playlist, type Playback } from "./Playlist";
import { Memories } from "./Memories";
import { useLocation, useNavigate } from "react-router-dom";

const shortcuts = [
  ["favorite", "Favoritos", Heart], ["memory", "Recuerdos", Camera],
  ["entry", "Diario", BookOpen], ["learning", "Aprendizajes", Sprout],
  ["goal", "Objetivos", Target], ["summary", "Resumen", Sparkles],
] as const;
function images(items: Item[]) {
  const result = new Set<string>();
  function walk(node: any) {
    if (node.type === "image" && typeof node.props?.url === "string" && node.props.url)
      result.add(node.props.url);
    node.children?.forEach(walk);
  }
  items.forEach((i) => i.content.blocks?.forEach(walk));
  return [...result];
}
export function Month({
  user,
  y,
  m,
  section,
  id,
  board,
  reload,
  player,
  years,
  notify,
}: {
  user: string;
  y: number;
  m: number;
  section?: string;
  id?: string;
  board: Board;
  reload: () => void;
  player: Playback;
  years: number[];
  notify: (s: string) => void;
}) {
  const go = useNavigate();
  const { state } = useLocation();
  const base = "/" + y + "/" + m,
    server = "/boards" + base,
    items = board.items;
  const [saving, setSaving] = useState(false);
  const list = (k: Kind) => items.filter((i) => i.kind === k);
  const visit = (s: string) => go(base + "/" + s);
  const open = (i: Item) => visit(i.kind + "/" + i.id);
  const newItem = (k: Kind) => visit(k + "/" + crypto.randomUUID());
  const editIntention = (id: string) => go(base + "/goal/" + id, {state: {fromIntentions: true}});
  const month = months[m - 1],
    title = board.content.title || month + ", " + y;
  const kind = section as Kind,
    edit = section === "edit",
    isKind = Object.hasOwn(names, section || "");
  const current = items.find((i) => i.id === id && i.kind === kind);
  const diary = section === "entry";
  const period = String(y).padStart(4, "0") + "-" + String(m).padStart(2, "0");
  const destroy = async (i: Item) => {
    if (
      !confirm(
        "¿Enviar " +
          (i.content.title || "este contenido") +
          " a la papelera por siete días?",
      )
    )
      return;
    try {
      await api("/items/" + i.id, "DELETE");
      reload();
    } catch (e) {
      notify((e as Error).message);
    }
  };
  async function clearMonth() {
    if (saving || !confirm("¿Eliminar definitivamente todo el contenido de este mes, incluida la papelera del mes? El mes seguirá disponible para empezar de nuevo.")) return;
    setSaving(true);
    try {
      await serial(() => api(server + "/content?version=" + board.version, "DELETE", undefined, user));
      if (items.some(item => item.id === player.current?.id)) player.close();
      reload();
      await notebook.drafts.where("user").equals(user).filter(d =>
        (d.path === server || d.path.startsWith(server + "/")) &&
        (d.resetVersion ?? 0) <= (board.resetVersion ?? 0)
      ).delete();
      notify("Contenido del mes eliminado.");
    } catch (e) {
      notify((e as Error).message);
      reload();
    } finally {
      setSaving(false);
    }
  }
  async function saveReflection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const reflectionText = String(new FormData(event.currentTarget).get("reflection") ?? "").trim();
    if (reflectionText === (board.content.reflectionText ?? "")) return;
    setSaving(true);
    const token = crypto.randomUUID(), key = user + server + ":" + token;
    try {
      await notebook.drafts.put({ key, user, token, path: server, field: "reflectionText",
        original: board.content.reflectionText, content: {reflectionText},
        version: board.version, resetVersion: board.resetVersion });
      await serial(() => sendDraft(key, user));
      reload();
      notify("Reflexión guardada.");
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  if (edit || diary || (isKind && id))
    return (
      <Compose
        field={diary ? "blocks" : edit ? (id && Object.hasOwn(monthFields,id) ? id as MonthField : "title") : undefined}
        key={base + section + id + ":" + (board.resetVersion ?? 0)}
        user={user}
        month={period}
        path={edit || diary ? server : server + "/items/" + id}
        kind={edit || diary ? undefined : kind}
        version={edit || diary ? board.version : current?.version || 0}
        resetVersion={board.resetVersion}
        initial={edit || diary ? board.content : current?.content || {}}
        starterBlocks={diary && !board.content.blocks ? list("entry").reverse().flatMap(({content}) => [
          ...(content.title ? [{type:"heading", props:{level:2}, content:content.title}] : []),
          ...(content.blocks ?? (content.text ? [{type:"paragraph", content:content.text}] : [])),
        ]) : undefined}
        pictures={images([{id:"diary",kind:"entry",version:board.version,content:board.content}, ...items])}
        back={() => {
          reload();
          go(edit || diary || (kind === "goal" && state?.fromIntentions) ? base : base + "/" + kind);
        }}
      />
    );
  const prev = (k: Kind, empty: string) =>
    list(k).length ? (
      <ul>
        {list(k)
          .slice(0, 3)
          .map((i) => (
            <li key={i.id}>
              <button className="plain" onClick={() => open(i)}>
                {i.kind === "goal" ? (i.content.done ? "☑ " : "☐ ") : ""}
                {i.content.title || "Sin título"}
              </button>
            </li>
          ))}
      </ul>
    ) : (
      <button className="plain muted" onClick={() => newItem(k)}>
        {empty}
      </button>
    );
  if (section === "summary")
    return (
      <article className="sheet">
        <BackButton onClick={() => go(base)} />
        <h1>Así se sintió {month.toLowerCase()}</h1>
        {board.content.quote && <p>{board.content.quote}</p>}
        <div className="stats">
          {Object.entries(names).map(([k, label]) => (
            <div key={k}>
              <strong>{k === "entry"
                ? Number(Boolean(board.content.blocks?.length || list("entry").length))
                : list(k as Kind).length}</strong>
              {label}
            </div>
          ))}
        </div>
        <p>
          {list("goal").filter((i) => i.content.done).length} de{" "}
          {list("goal").length} intenciones cumplidas.
        </p>
        {([
          ["learning", "Añadir aprendizaje"],
          ["favorite", "Añadir favorito"],
        ] as const).map(([k, action]) => (
          <section key={k}>
            <h2>{names[k]}</h2>
            {prev(k, action)}
          </section>
        ))}
      </article>
    );
  if (section === "memory")
    return <Memories key={base} items={list("memory")} back={() => go(base)} add={() => newItem("memory")}
      edit={open} remove={destroy} />;
  if (isKind)
    return (
      <article className="sheet">
        <BackButton onClick={() => go(base)} />
        <div className="row">
          <h1>{names[kind]}</h1>
          <button onClick={() => newItem(kind)}>
            Añadir
          </button>
        </div>
        {list(kind).length === 0 && (
          <p className="empty">Esta sección está vacía.</p>
        )}
        <div className="entries">
          {list(kind).map((i, index) => (
            <article key={i.id} className="entry">
              {i.content.image && (
                <img
                  src={i.content.image}
                  alt={i.content.title || "Fotografía"}
                />
              )}
              <div>
                {(i.content.date || i.content.category) && (
                  <small>
                    {i.content.date} {i.content.category}
                  </small>
                )}
                <h2>
                  <button className="plain" onClick={() => open(i)}>
                    {i.content.done ? "✓ " : ""}
                    {i.content.title || "Sin título"}
                  </button>
                </h2>
                {i.content.text && <p>{i.content.text}</p>}
              </div>
              {kind === "track" && i.content.url && (
                <button
                  aria-label="Reproducir pista"
                  onClick={() => player.play(list(kind), index)}
                >
                  <Play />
                </button>
              )}
              <button
                className="plain"
                aria-label="Enviar a la papelera"
                onClick={() => destroy(i)}
              >
                <Trash2 />
              </button>
            </article>
          ))}
        </div>
      </article>
    );
  const photos = list("photo").filter(i => i.content.image);

  const coverFocus = readFocus(coverFocusKey(user, server, board.content.image));
  const playlistName = "Mi playlist de " + month.toLowerCase();
  const favorite = list("favorite").find(i => i.content.category === "Playlist" && i.content.title === playlistName);
  const adjacent = (offset: number) => {
    const target = m + offset;
    if (target >= 1 && target <= 12) return "/" + y + "/" + target;
    const yearIndex = [...years].sort((a,b) => a-b);
    const next = yearIndex[yearIndex.indexOf(y) + offset];
    return next ? "/" + next + "/" + (offset < 0 ? 12 : 1) : undefined;
  };
  async function saveItem(kind: Kind, content: Content, item?: Item) {
    if (saving) return;
    setSaving(true);
    const path = server + "/items/" + (item?.id || crypto.randomUUID());
    const token = crypto.randomUUID(), key = user + path + ":" + token;
    try {
      await notebook.drafts.put({key, user, path, token, kind, content,
        version: item?.version || 0, resetVersion: board.resetVersion});
      await serial(() => sendDraft(key,user));
      reload();
    } catch (error) {
      notify(error instanceof Error ? error.message : "No se pudo guardar el cambio.");
    } finally { setSaving(false); }
  }
  return (
    <>
      <div className="cover month-cover">
        <img src={board.content.image || "/art/agua.jpg"} alt="" style={{objectPosition: coverFocus.join("% ") + "%"}} />
        <button className="light" onClick={() => visit("edit/image")}><ImageIcon />Cambiar portada</button>
      </div>
      <div className="titlebar">
        <img src="/art/lirio.jpg" alt="" />
        <div className="month-title">
          <h1>{title} <button className="edit-title icon" aria-label="Editar título" onClick={() => visit("edit/title")}><Pencil /></button></h1>
          <button className="dedication" onClick={() => visit("edit/text")}>{board.content.text || "Añadir una descripción"} <Heart /></button>
        </div>
        <div className="month-switch" aria-label="Navegación mensual">
          <button className="icon" aria-label="Mes anterior" disabled={!adjacent(-1)} onClick={() => go(adjacent(-1)!)}><ChevronLeft /></button>
          <span>{month}</span>
          <button className="icon" aria-label="Mes siguiente" disabled={!adjacent(1)} onClick={() => go(adjacent(1)!)}><ChevronRight /></button>
        </div>
      </div>
      <div className="dashboard">
        <aside className="keepsakes">
          <button className="polaroid-stack" aria-label="Cambiar foto pegada" onClick={() => visit("edit/polaroidImage")}>
            <span className="polaroid"><img alt="" src={board.content.polaroidImage || photos[0]?.content.image || "/art/mar.jpg"} /><img className="pencil-heart" alt="" src="/art/corazon.svg" /></span>
          </button>
          <button className="text-link photo-library" onClick={() => visit("photo")}>Fotografías del mes</button>
          <section className="intentions">
            <h2><Target />Intenciones del mes</h2>
            {list("goal").slice(0, 5).map(i => (
              <div className="intention-row" key={i.id}>
                <label className="intention">
                  <input type="checkbox" checked={!!i.content.done} disabled={saving}
                    onChange={() => saveItem("goal", {...i.content, done: !i.content.done}, i)} />
                  <span aria-hidden="true"><Check /></span>
                  {i.content.title || "Sin título"}
                </label>
                <button type="button" className="icon" disabled={saving}
                  aria-label={`Editar intención: ${i.content.title || "Sin título"}`}
                  onClick={() => editIntention(i.id)}>
                  <Pencil aria-hidden="true" />
                </button>
              </div>
            ))}
            <div className="intention-actions">
              <button className="text-link" onClick={() => editIntention(crypto.randomUUID())}>Añadir intención</button>
              {list("goal").length > 5 && <button className="text-link" onClick={() => visit("goal")}>Ver todas las intenciones</button>}
            </div>
          </section>
        </aside>
        <div className="maincol">
          <div className="duo music-row">
            <Playlist month={month} tracks={list("track")} player={player} add={() => newItem("track")} list={() => visit("track")}
              saved={!!favorite} favorite={() => favorite ? open(favorite) : saveItem("favorite", {
                title: playlistName, category: "Playlist", date: String(y).padStart(4,"0") + "-" + String(m).padStart(2,"0") + "-01",
              })} />
            <button className="quote-paper" onClick={() => visit("edit/quote")}>
              <span>{board.content.quote ? "“" + board.content.quote + "”" : "Añadir una frase al mes"}</span>
              <img src="/art/flores-secas.webp" alt="" />
            </button>
          </div>
          <nav className="shortcuts" aria-label="Secciones del mes">
            {shortcuts.map(([key,label,Icon]) => <Magnet key={key} padding={0} maxOffset={2} magnetStrength={30}>
              <button className="tile" onClick={() => visit(key)}><Icon />{label}</button>
            </Magnet>)}
          </nav>
          <section className="reflection">
            <div className="reflection-copy">
              <h2><Pencil />Así se sintió este mes</h2>
              <form className="reflection-form" onSubmit={saveReflection} key={base + ":" + (board.resetVersion ?? 0)}>
                <textarea name="reflection" aria-label="Reflexión del mes" placeholder="¿Cómo se sintió este mes?"
                  maxLength={500} rows={4} defaultValue={board.content.reflectionText || ""} />
                <button type="submit" className="light" disabled={saving}>Guardar reflexión</button>
              </form>
            </div>
            <div className="journal-photos">
              <button className="reflection-photo" aria-label="Cambiar foto de la reflexión" onClick={() => visit("edit/reflectionImage")}>
                <img src={board.content.reflectionImage || "/art/ventana.webp"} alt="" /><span><Camera /> Cambiar foto</span>
              </button>
            </div>
          </section>
          <div className="row wrap month-actions">
            {list("page").map((i) => (
              <button className="light" key={i.id} onClick={() => open(i)}>
                {i.content.title || "Página personal"}
              </button>
            ))}
            <button className="light" onClick={() => newItem("page")}>
              Crear página personal
            </button>
            <button className="plain month-trash" disabled={saving} onClick={clearMonth}>
              <Trash2 aria-hidden="true" />
              Eliminar contenido del mes
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
