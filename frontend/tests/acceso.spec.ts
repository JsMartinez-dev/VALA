import { test, expect } from "@playwright/test";

// El inicio de sesión y el registro deben explicar con claridad qué ocurre.
// Estas pruebas usan la API simulada: la UI es la misma en web y Desktop.

test("registrar con una cuenta existente muestra un mensaje claro", async ({ page }) => {
  await page.route("**/api/v1/me", (route) => route.fulfill({ status: 401, json: {} }));
  await page.route("**/api/v1/register", (route) =>
    route.fulfill({ status: 409, json: { code: "CONFLICT" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Iniciar sesión" })).toBeVisible({ timeout: 15000 });

  await page.getByRole("button", { name: "Crear cuenta" }).click();
  await page.locator('input[name="name"]').fill("Valentina");
  await page.locator('input[name="email"]').fill("vala@example.test");
  await page.locator('input[name="password"]').fill("contrasena-segura-1");
  await page.getByRole("button", { name: "Crear mi cuenta" }).click();

  await expect(page.getByRole("heading", { name: "Iniciar sesión" })).toBeVisible();
  await expect(page.locator('input[name="email"]')).toHaveValue("vala@example.test");
  await expect(page.getByRole("alert")).toHaveText(
    "Ya existe una cuenta en este dispositivo. Escribe tu contraseña para entrar o usa tu llave de recuperación.",
  );
});

test("un login incorrecto explica el error y permite reintentar", async ({ page }) => {
  await page.route("**/api/v1/me", (route) => route.fulfill({ status: 401, json: {} }));
  await page.route("**/api/v1/login", (route) =>
    route.fulfill({ status: 401, json: { code: "UNAUTHENTICATED" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Iniciar sesión" })).toBeVisible({ timeout: 15000 });

  for (let attempt = 0; attempt < 3; attempt++) {
    await page.locator('input[name="email"]').fill("vala@example.test");
    await page.locator('input[name="password"]').fill("incorrecta");
    await page.getByRole("button", { name: "Entrar" }).click();
    await expect(page.getByRole("alert")).toHaveText("Correo o contraseña incorrectos.");
  }
});
