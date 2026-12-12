import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

const board = { version: 1, content: { title: "Enero" }, items: [] };

async function mockSession(page: Page) {
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/me")) return route.fulfill({ json: { id: "lectora" } });
    if (path.endsWith("/years")) return route.fulfill({ json: [2026] });
    if (path.includes("/boards/2026/1")) return route.fulfill({ json: board });
    return route.fulfill({ json: [] });
  });
}

const night = "Activar modo noche";
const day = "Activar modo día";

test("sin clave el sistema decide y el toggle persiste entre recargas", async ({ page }) => {
  await mockSession(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/#/2026/1");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#171512");
  expect(await page.evaluate(() => localStorage.getItem("vala-theme"))).toBeNull();
  await expect(page.getByRole("button", { name: day })).toBeVisible();

  await page.getByRole("button", { name: day }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#faf6ef");
  await expect(page.getByRole("button", { name: night })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("vala-theme"))).toBe("light");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => localStorage.getItem("vala-theme"))).toBe("light");

  await page.getByRole("button", { name: night }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("button", { name: day })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("vala-theme"))).toBe("dark");
});

test("system sigue a prefers-color-scheme hasta una elección explícita", async ({ page }) => {
  await mockSession(page);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/#/2026/1");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => localStorage.getItem("vala-theme"))).toBeNull();

  await page.getByRole("button", { name: day }).click();
  expect(await page.evaluate(() => localStorage.getItem("vala-theme"))).toBe("light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("un valor corrupto se trata como system y el toggle sigue funcionando", async ({ page }) => {
  await mockSession(page);
  await page.addInitScript(() => localStorage.setItem("vala-theme", "blue"));
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/#/2026/1");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.getByRole("button", { name: night })).toBeVisible();

  await page.getByRole("button", { name: night }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => localStorage.getItem("vala-theme"))).toBe("dark");
});

test("con movimiento reducido no se activa la transición de cambio", async ({ page }) => {
  await mockSession(page);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/#/2026/1");
  await page.getByRole("button", { name: night }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(
    await page.evaluate(() =>
      document.documentElement.classList.contains("theme-switching"),
    ),
  ).toBe(false);
});

function themeBlock(css: string, selector: string) {
  const index = css.indexOf(selector);
  if (index < 0) throw new Error("No se encontró " + selector);
  const start = css.indexOf("{", index);
  const end = css.indexOf("}", start);
  return css.slice(start + 1, end);
}

function token(block: string, name: string) {
  const match = block.match(new RegExp("--" + name + ":\\s*(#[0-9a-fA-F]{3,8})"));
  if (!match) throw new Error("Falta el token --" + name);
  const hex = match[1];
  return hex.length === 4
    ? "#" + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3]
    : hex.slice(0, 7);
}

function luminance(hex: string) {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(foreground: string, background: string) {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

test("el toggle no desborda el crumb a 390, 820 y 1440 px", async ({ page }) => {
  await mockSession(page);
  for (const width of [390, 820, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/#/2026/1");
    const toggle = page.getByRole("button", { name: night });
    await expect(toggle).toBeVisible();
    const overflow = await page.evaluate(() => {
      const crumb = document.querySelector(".crumb") as HTMLElement;
      return crumb.scrollWidth - crumb.clientWidth;
    });
    expect(overflow, `desborde a ${width} px`).toBeLessThanOrEqual(1);
    const box = await toggle.boundingBox();
    expect(box!.x + box!.width, `toggle fuera de ${width} px`).toBeLessThanOrEqual(width);
  }
});

test("los tokens conservan el claro y cumplen contraste AA en ambos temas", () => {
  const css = readFileSync("src/journal.css", "utf8");
  const light = themeBlock(css, ":root {");
  const dark = themeBlock(css, ':root[data-theme="dark"] {');

  expect(token(light, "canvas")).toBe("#faf6ef");
  expect(token(light, "ink")).toBe("#413d30");
  expect(token(light, "title")).toBe("#746c48");
  expect(token(light, "sheet")).toBe("#fffdf8");
  expect(token(dark, "canvas")).toBe("#171512");
  expect(token(dark, "ink")).toBe("#ebe4d4");
  expect(token(dark, "accent")).toBe("#5a6a45");

  const pairs = [
    ["ink", "canvas"],
    ["ink", "sidebar"],
    ["muted", "canvas"],
    ["title", "canvas"],
    ["link", "canvas"],
    ["note-ink", "note"],
    ["accent-ink", "accent"],
    ["on-paper", "paper-keep"],
    ["danger", "danger-soft"],
    ["muted", "sheet"],
  ];
  for (const [theme, block] of [["claro", light], ["oscuro", dark]] as const) {
    for (const [foreground, background] of pairs) {
      const ratio = contrast(token(block, foreground), token(block, background));
      expect(
        ratio,
        `${theme}: --${foreground} sobre --${background} = ${ratio.toFixed(2)}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
});
