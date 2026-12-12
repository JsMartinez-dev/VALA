export const THEME_KEY = "vala-theme";
export type ThemeMode = "light" | "dark" | "system";
export type Theme = "light" | "dark";

const THEME_COLOR: Record<Theme, string> = {
  light: "#faf6ef",
  dark: "#171512",
};

function isMode(value: string | null): value is ThemeMode {
  return value === "light" || value === "dark" || value === "system";
}

function prefersDark(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function readThemeMode(): ThemeMode {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return isMode(value) ? value : "system";
  } catch {
    return "system";
  }
}

export function resolveTheme(mode: ThemeMode): Theme {
  if (mode === "system") return prefersDark() ? "dark" : "light";
  return mode;
}

export function readAppliedTheme(): Theme {
  const applied = document.documentElement.dataset.theme;
  return applied === "dark" || applied === "light"
    ? applied
    : resolveTheme(readThemeMode());
}

function reducedMotion(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

let switchTimer: ReturnType<typeof setTimeout> | undefined;

export function applyTheme(theme: Theme, { animate = false } = {}) {
  try {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", THEME_COLOR[theme]);
    if (animate && !reducedMotion()) {
      root.classList.add("theme-switching");
      clearTimeout(switchTimer);
      switchTimer = setTimeout(() => root.classList.remove("theme-switching"), 200);
    } else {
      clearTimeout(switchTimer);
      root.classList.remove("theme-switching");
    }
  } catch {
    // A theme failure must never break the interface.
  }
}

export function writeThemeMode(mode: ThemeMode) {
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch {
    // The in-memory theme still applies until the app closes.
  }
}
