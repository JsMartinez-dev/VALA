import { test, expect } from "@playwright/test";

// Rutas nuevas de escritorio (Ajustes / Acerca de) y acciones de papelera,
// verificadas en modo web con la API simulada: la UI es la misma en ambos
// perfiles y en Desktop estas rutas usan la capa local (SQLite) en lugar
// de /api/v1. La lógica local completa se verifica en
// scripts/desktop-offline-check.mjs (node:sqlite).

const board = {
  version: 0, resetVersion: 0, content: { title: "Enero" },
  items: [{ id: "11111111-1111-4111-8111-111111111111", kind: "entry", version: 1, content: { title: "Entrada" } }],
};

async function mockSession(page: import("@playwright/test").Page) {
  await page.route("**/api/v1/me", (route) => route.fulfill({ json: { id: "cuenta-ficticia" } }));
  await page.route("**/api/v1/years", (route) => route.fulfill({ json: [2026] }));
  await page.route("**/api/v1/years/2026", (route) =>
    route.fulfill({ json: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, content: {}, deleted_at: null })) }),
  );
  await page.route("**/api/v1/boards/2026/1*", (route) => route.fulfill({ json: board }));
  await page.route("**/api/v1/trash", (route) =>
    route.fulfill({
      json: [{
        id: "22222222-2222-4222-8222-222222222222", kind: "memory", year: 2026, month: 1,
        content: { title: "Recuerdo en papelera" }, deleted_at: new Date().toISOString(),
      }],
    }),
  );
}

test("ajustes y acerca de se abren desde la barra lateral", async ({ page }) => {
  await mockSession(page);
  await page.goto("/#/ajustes");
  await expect(page.getByRole("heading", { name: "Ajustes" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Almacenamiento" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Crear copia de seguridad" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Exportar recuerdos" })).toBeVisible();
  await page.getByRole("button", { name: "Acerca de" }).click();
  await expect(page.getByRole("heading", { name: "Acerca de VALA" })).toBeVisible();
  await expect(page.getByText("Versión del esquema de datos")).toBeVisible();
});

test("la papelera ofrece restaurar, eliminar definitivamente y vaciar", async ({ page }) => {
  await mockSession(page);
  let deleted = false;
  await page.route("**/api/v1/trash/items/*", async (route) => {
    if (route.request().method() === "DELETE") { deleted = true; await route.fulfill({ status: 200, body: "" }); }
    else await route.fulfill({ status: 200, body: "" });
  });
  await page.goto("/#/papelera");
  await expect(page.getByRole("heading", { name: "Papelera", exact: true })).toBeVisible();
  await expect(page.getByText("Recuerdo en papelera")).toBeVisible();
  await expect(page.getByRole("button", { name: "Restaurar", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Vaciar papelera", exact: true })).toBeVisible();
  page.on("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Eliminar definitivamente", exact: true }).click();
  await expect.poll(() => deleted).toBe(true);
});

test("el resumen de un mes vacío no rompe la vista", async ({ page }) => {
  await mockSession(page);
  await page.route("**/api/v1/boards/2026/1*", (route) =>
    route.fulfill({ json: { version: 0, resetVersion: 0, content: {}, items: [] } }),
  );
  await page.goto("/#/2026/1/summary");
  await expect(page.getByRole("heading", { name: /Así se sintió enero/i })).toBeVisible();
  await expect(page.getByText("0 de 0 intenciones cumplidas.")).toBeVisible();
});
