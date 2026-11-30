import { expect, test } from "@playwright/test";

const url = process.env.STIVA_OIDC_URL;

for (const role of ["viewer", "admin"] as const) {
  test(`Keycloak ${role} session reaches Stiva with the expected grants`, async ({ page }) => {
    const username = process.env[`STIVA_OIDC_${role.toUpperCase()}_USER`];
    const password = process.env[`STIVA_OIDC_${role.toUpperCase()}_PASSWORD`];
    if (!url || !username || !password)
      throw new Error("Set the staging OIDC URL and test account credentials");
    await page.goto(url);
    const start = page.getByRole("button", { name: /sign in with/i });
    if (await start.isVisible()) await start.click();
    await page.locator("#username").fill(username);
    await page.locator("#password").fill(password);
    await page.locator("#kc-login").click();
    await expect(page.getByRole("button", { name: "Manage servers" })).toBeVisible();
    const result = await page.request.get(new URL("/api/access", url).href);
    expect(result.ok()).toBeTruthy();
    expect((await result.json()).grants).toEqual(
      expect.arrayContaining([expect.objectContaining({ role })]),
    );
    if (role === "admin") {
      await page.getByRole("button", { name: "Workspace audit" }).click();
      await expect(page.getByRole("dialog", { name: "Workspace audit" })).toBeVisible();
    } else {
      await expect(page.getByRole("button", { name: "Manage servers" })).toBeDisabled();
      const denied = await page.request.post(new URL("/api/servers", url).href, { data: {} });
      expect(denied.status()).toBe(403);
    }
  });
}
