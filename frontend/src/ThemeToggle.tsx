import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { Moon, Sun } from "lucide-react";
import {
  applyTheme,
  readAppliedTheme,
  readThemeMode,
  resolveTheme,
  THEME_KEY,
  writeThemeMode,
  type Theme,
  type ThemeMode,
} from "./theme";

type ThemeContextValue = {
  theme: Theme;
  mode: ThemeMode;
  toggle: () => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>(readThemeMode);
  const [theme, setTheme] = useState<Theme>(readAppliedTheme);

  useEffect(() => {
    applyTheme(theme, { animate: false });
  }, []); // The theme script already picked the first paint; this seals it.

  useEffect(() => {
    if (mode !== "system" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      const next = resolveTheme("system");
      setTheme(next);
      applyTheme(next, { animate: true });
    };
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, [mode]);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== THEME_KEY && event.key !== null) return;
      const nextMode = readThemeMode();
      const nextTheme = resolveTheme(nextMode);
      setMode(nextMode);
      setTheme(nextTheme);
      applyTheme(nextTheme, { animate: false });
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  const toggle = useCallback(() => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    writeThemeMode(next);
    setMode(next);
    setTheme(next);
    applyTheme(next, { animate: true });
  }, [theme]);

  return (
    <ThemeContext.Provider value={{ theme, mode, toggle }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used inside ThemeProvider");
  return value;
}

export function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const label = theme === "dark" ? "Activar modo día" : "Activar modo noche";
  return (
    <button
      type="button"
      className="icon theme-toggle"
      aria-label={label}
      title={label}
      onClick={toggle}
    >
      {theme === "dark" ? (
        <Sun aria-hidden="true" />
      ) : (
        <Moon aria-hidden="true" />
      )}
    </button>
  );
}
