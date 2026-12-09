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
      if (process.env.STIVA_OIDC_LOCAL_TLS === "1") {
        const headers = { "Content-Type": "application/octet-stream" };
        const streamed = await page.request.put(
          new URL("/api/stream/upload?bucket=fixture&key=proxy-limit", url).href,
          { headers, data: Buffer.alloc(2 * 1024 ** 2) },
        );
        expect(streamed.status()).toBe(400);
        expect((await streamed.json()).error.message).toMatch(/select an s3 server/i);

        const oversizedPart = await page.request.put(
          new URL("/api/resumable-uploads/fixture/part?number=1", url).href,
          { headers, data: Buffer.alloc(17 * 1024 ** 2) },
        );
        expect(oversizedPart.status()).toBe(413);
      }
      await page.getByRole("button", { name: "Workspace audit" }).click();
      await expect(page.getByRole("dialog", { name: "Workspace audit" })).toBeVisible();
    } else {
      await expect(page.getByRole("button", { name: "Manage servers" })).toBeDisabled();
      const denied = await page.request.post(new URL("/api/servers", url).href, { data: {} });
      expect(denied.status()).toBe(403);
    }
  });
}
