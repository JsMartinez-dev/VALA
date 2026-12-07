import { coverFocusKey, readFocus } from "./coverFocus";
import { logo } from "./Brand";
import { BackButton } from "./BackButton";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  upload,
  sendDraft,
  notebook,
  localDate,
  HttpError,
  monthFields, type MonthField,
  type Content,
  type Draft,
  type Kind,
} from "./data";
const Editor = lazy(() => import("./Editor"));
export function Compose({
  user,
  path,
  kind,
  version,
  initial,
  month,
  back,
  pictures, field, resetVersion, starterBlocks,
}: {
  user: string;
  path: string;
  kind?: Kind;
  version: number;
  initial: Content;
  month: string;
  back: () => void;
  pictures: string[];
  field?: MonthField;
  resetVersion?: number;
  starterBlocks?: Content["blocks"];
}) {
  const [key] = useState(() => user + path + ":" + crypto.randomUUID());
  const [data, setData] = useState<Content>({
    ...initial,
    ...(starterBlocks && !initial.blocks ? { blocks: starterBlocks } : {}),
    ...(kind && !initial.date
      ? { date: localDate().startsWith(month) ? localDate() : month + "-01" }
      : {}),
  });
  const original = useRef(field ? initial[field] : undefined);
  const focusKey = coverFocusKey(user, path, data.image);
  const [focus, setFocus] = useState(() => readFocus(focusKey));
  useEffect(() => setFocus(readFocus(focusKey)), [focusKey]);
  function moveFocus(axis: number, value: number) {
    const next: [number, number] = [...focus];
    next[axis] = value;
    setFocus(next);
    try { localStorage.setItem(focusKey, JSON.stringify(next)); }
    catch { setStatus("No se pudo guardar el encuadre en este dispositivo."); }
  }
  const current = useRef(data),
    rev = useRef(version),
    timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [status, setStatus] = useState(""),
    [loaded, setLoaded] = useState(false),
    [busy, setBusy] = useState(false);
  const localWrites = useRef(Promise.resolve(true));
  const save = async () => {
    const write = localWrites.current;
    if (!(await write)) return false;
    try {
      const submitted = current.current;
      const v = await sendDraft(key, user);
      if (v !== undefined) {
        rev.current = v;
        if (field) original.current = submitted[field];
        if (write === localWrites.current) setStatus("Guardado");
      }
    } catch (e) {
      if (write === localWrites.current) setStatus(
        e instanceof HttpError
          ? e.message + " Tu borrador sigue en este dispositivo."
          : "Borrador guardado en este dispositivo",
      );
    }
    return true;
  };
  useEffect(() => {
    let live = true;
    notebook.drafts.get(key).then((d) => {
      if (live) {
        if (d) {
          rev.current = d.version;
          current.current = d.content;
          setData(d.content);
        }
        setLoaded(true);
      }
    }).catch(() => {
      if (live) {
        setStatus("No se pudo cargar el borrador local. Los cambios que hagas aquí podrían no guardarse.");
        setLoaded(true);
      }
    });
    window.addEventListener("online", save);
    return () => {
      live = false;
      window.removeEventListener("online", save);
      clearTimeout(timer.current);
      void save();
    };
  }, [key]);
  function edit(delta: Content) {
    const value = { ...current.current, ...delta };
    current.current = value;
    setData(value);
    if (kind === "memory" && (!value.image || !value.date)) return;
    setStatus("Guardando…");
    localWrites.current = localWrites.current
      .then(() =>
        notebook.transaction("rw", notebook.drafts, async () => {
          const previous = await notebook.drafts.get(key);
          const d: Draft = {
            key,
            path,
            user,
            kind, field, resetVersion, original: previous ? previous.original : original.current,
            version: previous?.version ?? rev.current,
            content: value,
            token: crypto.randomUUID(),
          };
          await notebook.drafts.put(d);
        }),
      )
      .then(() => true)
      .catch(() => {
        setStatus("No se pudo guardar este cambio en el dispositivo. Conserva el editor abierto.");
        return false;
      });
    clearTimeout(timer.current);
    timer.current = setTimeout(save, 650);
  }
  async function attach(file?: File) {
    if (!file) return;
    setBusy(true);
    setStatus(kind === "track" ? "Optimizando y subiendo audio…" : "Subiendo imagen…");
    try {
      const url = await upload(file, kind === "track");
      edit(
        kind === "track"
          ? { url, title: current.current.title || file.name }
          : { [field || "image"]: url },
      );
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function close() {
    clearTimeout(timer.current);
    if (await save()) back();
  }
  const photoField = field === "reflectionImage" || field === "polaroidImage" ? field : undefined;
  const preview = photoField ? data[photoField] : kind ? data.image : undefined;
  return (
    <article className={field === "blocks" ? "sheet diary-sheet" : "sheet"}>
      <header className="row">
        <BackButton label="Volver" disabled={busy} onClick={close} />
        <small role="status">{status}</small>
      </header>
      {loaded && (
        <>
          {field === "blocks" ? <div className="diary-heading">
            <img src={logo} alt="Vala" width="1254" height="1254" />
            <h1>Mi diario</h1>
          </div> : field && <h1>{monthFields[field]}</h1>}
          {kind !== "memory" && (!field || field === "title") && <label>
            Título
            <input
              maxLength={500}
              value={data.title || ""}
              onChange={(e) => edit({ title: e.target.value })}
            />
          </label>}
          {kind && (
            <label>
              Fecha
              <input
                type="date"
                value={data.date || ""}
                min={month + "-01"}
                max={
                  month +
                  "-" +
                  new Date(
                    Number(month.slice(0, 4)),
                    Number(month.slice(5)),
                    0,
                  ).getDate()
                }
                onChange={(e) => edit({ date: e.target.value })}
              />
            </label>
          )}
          {field === "blocks" || kind === "entry" || kind === "page" ? (
            <Suspense fallback={<p>Abriendo editor…</p>}>
              <Editor
                blocks={data.blocks}
                change={(blocks) => edit({ blocks })}
                onError={setStatus}
              />
            </Suspense>
          ) : kind !== "memory" && (!field || field === "text") && (
            <label>
              {kind ? "Notas" : "Descripción"}
              <textarea
                value={data.text || ""}
                rows={4}
                onChange={(e) => edit({ text: e.target.value })}
              />
            </label>
          )}
          {!kind && (!field || field === "quote") && (
            <label>
              Frase del mes
              <input
                value={data.quote || ""}
                onChange={(e) => edit({ quote: e.target.value })}
              />
            </label>
          )}
          {kind === "favorite" && (
            <label>
              Categoría
              <input
                placeholder="Libro, película, lugar…"
                value={data.category || ""}
                onChange={(e) => edit({ category: e.target.value })}
              />
            </label>
          )}
          {kind === "goal" && (
            <label className="check">
              <input
                type="checkbox"
                checked={!!data.done}
                onChange={(e) => edit({ done: e.target.checked })}
              />
              Intención cumplida
            </label>
          )}
          {((!kind && (!field || ["image","reflectionImage","polaroidImage"].includes(field))) ||
            (kind && ["track", "photo", "memory", "favorite"].includes(kind))) && (
            <label>
              {kind === "track"
                ? "Archivo de audio"
                : kind
                  ? "Fotografía"
                  : field ? monthFields[field] : "Portada"}
              <input
                type="file"
                disabled={busy}
                accept={
                  kind === "track"
                    ? ".mp3,.wav,.m4a,.aac,.flac,.ogg,.opus,audio/mpeg,audio/wav,audio/mp4,audio/aac,audio/flac,audio/ogg"
                    : "image/jpeg,image/png,image/webp"
                }
                onChange={(e) => attach(e.target.files?.[0])}
              />
            </label>
          )}
          {kind === "photo" && pictures.length > 0 && (
            <fieldset>
              <legend>Elegir del diario</legend>
              <div className="thumbs">
                {pictures.map((url) => (
                  <button key={url} onClick={() => edit({ image: url })}>
                    <img src={url} alt="Seleccionar foto del diario" />
                  </button>
                ))}
              </div>
            </fieldset>
          )}
          {!kind && (!field || field === "image") && <fieldset className="focus-editor">
            <legend>Encuadre de la portada en este dispositivo</legend>
            <img src={data.image || "/art/agua.jpg"} alt="Vista previa del encuadre" style={{objectPosition: focus.join("% ") + "%"}} />
            {["Horizontal", "Vertical"].map((label, i) => <label key={label}>{label}
              <input type="range" min="0" max="100" value={focus[i]} onChange={e => moveFocus(i, Number(e.target.value))} />
            </label>)}
          </fieldset>}
          {data.url && <audio controls src={data.url} />}
          {field !== "blocks" && <div className={preview || field === "image" ? "photo-finish" : undefined}>
            {preview && <img className="preview" alt={photoField ? monthFields[photoField] : "Fotografía seleccionada"} src={preview} />}
            <button onClick={close} disabled={busy || (kind === "memory" && (!data.image || !data.date))}>
              Listo
            </button>
          </div>}
        </>
      )}
    </article>
  );
}
