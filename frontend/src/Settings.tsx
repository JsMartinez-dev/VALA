import { useEffect, useState } from "react";
import { api, formatBytes, isDesktop } from "./data";

type StorageInfo = {
  dataDir: string;
  schemaVersion: number;
  appVersion: string;
  dbBytes: number;
  mediaBytes: number;
  thumbsBytes: number;
  trashBytes: number;
  totalBytes: number;
};

export function Settings({ user, tab }: { user: string; tab: "ajustes" | "acerca" }) {
  const desktop = isDesktop();
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [orphans, setOrphans] = useState<{ relative: string; size: number }[]>([]);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [lastBackup, setLastBackup] = useState(() => {
    try { return localStorage.getItem("vala-last-backup") || ""; } catch { return ""; }
  });
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const load = async () => {
    if (!desktop) return;
    try {
      const [storage, orph] = await Promise.all([
        api<StorageInfo>("/storage"),
        api<{ relative: string; size: number }[]>("/media/orphans"),
      ]);
      setInfo(storage);
      setOrphans(orph);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  useEffect(() => { void load(); }, [user]);

  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    setMsg("");
    try {
      setMsg(await fn());
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  if (tab === "acerca") {
    return (
      <article className="sheet">
        <h1>Acerca de VALA</h1>
        <p>VALA · Tu vida merece ser recordada.</p>
        <dl>
          <dt>Versión de la aplicación</dt>
          <dd>{info?.appVersion ?? "1.0.0"}</dd>
          <dt>Versión del esquema de datos</dt>
          <dd>{info?.schemaVersion ?? 3}</dd>
          <dt>Modo</dt>
          <dd>{desktop ? "Escritorio · 100% offline (SQLite local, sin servidores)" : "Web · Spring Boot + PostgreSQL"}</dd>
          <dt>Carpeta de datos</dt>
          <dd>{info?.dataDir || "No disponible en este modo"}</dd>
        </dl>
        <p>
          En escritorio, tus datos viven solo en este equipo, en la carpeta
          de datos indicada arriba. La contraseña protege el acceso dentro de
          la aplicación; los archivos en disco no están cifrados, así que
          protege tu equipo y guarda copias de seguridad con regularidad.
        </p>
        <p>
          La desinstalación no borra tus datos: conserva la carpeta de datos
          o haz una copia antes de desinstalar.
        </p>
      </article>
    );
  }

  return (
    <article className="sheet">
      <h1>Ajustes</h1>
      <p role="status">{msg}</p>
      {!desktop && (
        <p>
          Las copias de seguridad, el almacenamiento y la limpieza de medios
          están disponibles en la aplicación de escritorio. Aquí puedes ver
          esta información cuando uses VALA instalada en Windows.
        </p>
      )}
      <section className="card">
        <h2>Almacenamiento</h2>
        {info ? (
          <dl>
            <dt>Carpeta de datos</dt>
            <dd>{info.dataDir}</dd>
            <dt>Base de datos</dt>
            <dd>{formatBytes(info.dbBytes)}</dd>
            <dt>Fotografías y audio</dt>
            <dd>{formatBytes(info.mediaBytes)}</dd>
            <dt>Miniaturas</dt>
            <dd>{formatBytes(info.thumbsBytes)}</dd>
            <dt>Papelera</dt>
            <dd>{formatBytes(info.trashBytes)}</dd>
            <dt>Total</dt>
            <dd>{formatBytes(info.totalBytes)}</dd>
            <dt>Última copia de seguridad</dt>
            <dd>{lastBackup || "Aún no hay copias"}</dd>
          </dl>
        ) : (
          <p className="empty">Cargando información de almacenamiento…</p>
        )}
        <div className="row wrap">
          <button disabled={!desktop || !!busy} onClick={() => run("Copia", async () => {
            const res = await api<{ path: string; bytes: number }>("/backup", "POST");
            const when = new Date().toLocaleString("es-CO");
            try { localStorage.setItem("vala-last-backup", `${when} · ${res.path}`); } catch { /* noop */ }
            setLastBackup(`${when} · ${res.path}`);
            return `Copia creada (${formatBytes(res.bytes)}) en ${res.path}.`;
          })}>Crear copia de seguridad</button>
          <button className="light" disabled={!desktop || !!busy} onClick={() => run("Restaurar", async () => {
            if (!confirm("Restaurar una copia reemplaza tus datos actuales. Se guardará primero una copia de seguridad de lo que tienes ahora. ¿Continuar?")) return "Restauración cancelada.";
            const res = await api<{ restoredFiles: number; missingMedia: string[] }>("/restore", "POST");
            return `Restaurados ${res.restoredFiles} archivos.` + (res.missingMedia.length ? ` Medios no recuperados: ${res.missingMedia.join(", ")}.` : " Sin medios faltantes.");
          })}>Restaurar copia</button>
          <button className="light" disabled={!desktop || !!busy} onClick={() => run("Abrir", async () => {
            await api("/open-data-dir", "POST");
            return "Carpeta de datos abierta.";
          })}>Abrir carpeta de datos</button>
        </div>
      </section>

      <section className="card">
        <h2>Recuerdos</h2>
        <p>Exporta o importa tus recuerdos en JSON (formato vala-export v1). La importación combina con lo que ya tienes, no lo reemplaza.</p>
        <div className="row wrap">
          <button disabled={!desktop || !!busy} onClick={() => run("Exportar", async () => {
            const res = await api<{ path: string; count: number }>("/export", "POST");
            return `Exportados ${res.count} recuerdos a ${res.path}.`;
          })}>Exportar recuerdos</button>
          <button className="light" disabled={!desktop || !!busy} onClick={() => run("Importar", async () => {
            const res = await api<{ importedBoards: number; importedItems: number; skipped: number }>("/import", "POST");
            return `Importados ${res.importedItems} recuerdos en ${res.importedBoards} meses. Omitidos: ${res.skipped}.`;
          })}>Importar recuerdos</button>
        </div>
      </section>

      <section className="card">
        <h2>Medios</h2>
        <p>
          {orphans.length
            ? `Hay ${orphans.length} archivo(s) sin referencia (${formatBytes(orphans.reduce((s, o) => s + o.size, 0))}), con más de un día de antigüedad.`
            : "No hay archivos huérfanos."}
        </p>
        <div className="row wrap">
          <button className="light" disabled={!desktop || !!busy || !orphans.length} onClick={() => run("Limpiar", async () => {
            const res = await api<{ removed: number }>("/media/cleanup", "POST");
            return `Se eliminaron ${res.removed} archivo(s) huérfano(s).`;
          })}>Limpiar archivos huérfanos</button>
          <button className="light" disabled={!desktop || !!busy} onClick={() => run("Vaciar", async () => {
            if (!confirm("¿Vaciar la papelera definitivamente? Esto no se puede deshacer.")) return "Operación cancelada.";
            const res = await api<{ items: number; boards: number }>("/trash/empty", "POST");
            return `Papelera vaciada: ${res.items} ficha(s) y ${res.boards} mes(es) eliminados definitivamente.`;
          })}>Vaciar papelera</button>
        </div>
      </section>

      <section className="card">
        <h2>Cuenta</h2>
        <form onSubmit={(e) => {
          e.preventDefault();
          if (newPassword !== confirmPassword) { setMsg("La nueva contraseña no coincide con la confirmación."); return; }
          void run("Contraseña", async () => {
            await api("/change-password", "POST", { currentPassword, newPassword });
            setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
            return "Contraseña cambiada.";
          });
        }}>
          <label>
            Contraseña actual
            <input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required />
          </label>
          <label>
            Nueva contraseña (mínimo 10 caracteres)
            <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} minLength={10} required />
          </label>
          <label>
            Confirmar nueva contraseña
            <input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} minLength={10} required />
          </label>
          <button disabled={!desktop || !!busy}>Cambiar contraseña</button>
        </form>
        <p>Si olvidaste tu contraseña, usa “Recuperar acceso” en la pantalla de inicio de sesión con tu llave de recuperación.</p>
      </section>
      {busy && <p role="status">Procesando: {busy}…</p>}
    </article>
  );
}
