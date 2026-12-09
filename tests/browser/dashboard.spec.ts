import { createHash } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import { mockStorage, reset } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await reset(page);
  await mockStorage(page);
});

test("empty workspace, server CRUD, bucket and folder navigation, search and safe preview", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "A home for all your storage." })).toBeVisible();
  await page.getByRole("button", { name: "Connect your first server" }).click();
  await expect(page.getByRole("dialog", { name: "Manage servers" })).toBeVisible();
  await page.getByLabel("Server name").fill("Development");
  await page.getByLabel("Endpoint URL").fill("http://127.0.0.1:9000");
  await page.getByLabel("Access key", { exact: true }).fill("browser-access");
  await page.getByLabel("Secret key", { exact: true }).fill("browser-secret");
  await page.route("**/api/servers/test", (route) =>
    route.fulfill({ json: { connected: true, bucket_count: 2 } }),
  );
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("status")).toContainText("Connected successfully");
  await page.getByRole("button", { name: "Add server", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Manage servers" })).not.toBeVisible();
  await expect(page.getByLabel("Select S3 server").locator("option:checked")).toHaveText(
    "Development",
  );
  await page.getByRole("button", { name: "Manage servers" }).click();
  await expect(page.getByRole("button", { name: "Development us-east-1" })).toBeVisible();
  await page.getByRole("button", { name: "Development us-east-1" }).click();
  await expect(page.getByLabel("Access key", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Secret key", { exact: true })).toHaveValue("");
  await page.getByLabel("Server name").fill("Development updated");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("dialog", { name: "Manage servers" })).not.toBeVisible();
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await expect(page.getByRole("heading", { name: "project-assets." })).toBeVisible();
  await expect(page.getByRole("button", { name: "hello.txt", exact: true })).toBeVisible();
  await page.screenshot({
    path: "test-results/stiva-desktop.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.getByLabel("Search this page").fill("photo");
  await expect(page.getByRole("button", { name: "hello.txt", exact: true })).not.toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await page.route("**/api/buckets/project-assets/objects?*startsWith=arch*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({
      json: {
        prefixes: [],
        objects: [
          {
            key: query.has("continuationToken") ? "archive/second.txt" : "archive/first.txt",
            size: 5,
          },
        ],
        next_token: query.has("continuationToken") ? null : "opaque-page-two",
      },
    });
  });
  await page.getByLabel("Object key starts with").fill("arch");
  await page.getByRole("button", { name: "Search folder tree" }).click();
  await expect(page.getByRole("button", { name: "archive/first.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByRole("button", { name: "archive/second.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear prefix search" }).click();
  await expect(page.getByRole("button", { name: "hello.txt", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "documents", exact: true }).click();
  await expect(page.getByRole("button", { name: "notes.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Parent folder" }).click();
  await page.getByRole("button", { name: "hello.txt", exact: true }).click();
  await expect(page.getByText("Hello Stiva!", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Metadata", exact: true }).click();
  await expect(page.getByText("text/plain", { exact: true })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Copy presigned URL" }).click();
  await expect(page.getByRole("dialog", { name: "Presigned download URL" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Download URL", exact: true })).toHaveValue(
    "http://127.0.0.1:4173/example-signed-download",
  );
  await expect(page.getByRole("link", { name: "Open download" })).toHaveAttribute(
    "href",
    "http://127.0.0.1:4173/example-signed-download",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByRole("button", { name: "Manage servers" }).click();
  await page.getByRole("button", { name: "Remove Development updated", exact: true }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await page.getByRole("button", { name: "Close dialog" }).click();
  await expect(page.getByRole("heading", { name: "A home for all your storage." })).toBeVisible();
});

test("new folder, deletion, and backend upload progress", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  let folderKey = "";
  await page.route("**/api/buckets/project-assets/folders", (route) => {
    folderKey = route.request().postDataJSON().key;
    return route.fulfill({ status: 201, json: { key: folderKey } });
  });
  await page.getByRole("button", { name: "New folder" }).click();
  await page.getByLabel("Folder name").fill("new-folder");
  await page.getByRole("button", { name: "Create folder" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  expect(folderKey).toBe("new-folder/");
  await page.route("**/api/buckets/project-assets/objects", (route) =>
    route.fulfill({
      json: { deleted: route.request().postDataJSON().keys, errors: [] },
    }),
  );
  await page.getByLabel("Select hello.txt", { exact: true }).check();
  await page.getByRole("button", { name: "Delete (1)", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("hello.txt");
  await page.getByRole("button", { name: "Delete objects", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.route("**/api/buckets/project-assets/objects/metadata?*", (route) =>
    route.fulfill({
      status: 404,
      json: { error: { message: "S3 bucket or object not found." } },
    }),
  );
  await page.getByLabel("Transfer through backend").check();
  await page.getByLabel("Upload files", { exact: true }).setInputFiles({
    name: "upload.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("uploaded content"),
  });
  await expect(page.getByText("Upload complete", { exact: true })).toBeVisible();
  expect(await (await page.request.get("/__test/upload")).text()).toBe("uploaded content");
});

test("server switching clears bucket context and uses the correct header", async ({ page }) => {
  const one = await page.request.post("/api/servers", {
    data: {
      name: "One",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "one",
      secret_key: "one-secret",
      force_path_style: true,
    },
  });
  const two = await page.request.post("/api/servers", {
    data: {
      name: "Two",
      endpoint_url: "http://127.0.0.1:9001",
      region: "us-east-1",
      access_key: "two",
      secret_key: "two-secret",
      force_path_style: true,
    },
  });
  const first = await one.json();
  const second = await two.json();
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("region", { name: "One", exact: true })
    .getByRole("button", { name: "project-assets" })
    .click();
  await expect(page.getByRole("heading", { name: "project-assets." })).toBeVisible();
  const next = page.waitForRequest(
    (req) => req.url().endsWith("/api/buckets") && req.headers()["x-s3-server-id"] === second.id,
  );
  await page.getByLabel("Select S3 server").selectOption(second.id);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await next;
  await expect(page.getByRole("heading", { name: "Your storage workspace." })).toBeVisible();
  expect(first.id).not.toBe(second.id);
});

test("mobile navigation and accessible dialog keyboard dismissal", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.request.post("/api/servers", {
    data: {
      name: "Mobile",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "mobile",
      secret_key: "mobile-secret",
      force_path_style: true,
    },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Toggle buckets" }).click();
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await expect(page.getByRole("heading", { name: "project-assets." })).toBeVisible();
  expect(
    await page
      .locator(".stat small")
      .evaluateAll((labels) => labels.every((label) => label.scrollWidth <= label.clientWidth)),
  ).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({
    path: "test-results/stiva-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Manage servers" }).click();
  await expect(page.getByRole("dialog", { name: "Manage servers" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Close dialog" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
});

test("failed direct upload offers an explicit backend retry", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.route("**/api/buckets/project-assets/objects/metadata?*", (route) =>
    route.fulfill({
      status: 404,
      json: { error: { message: "S3 bucket or object not found." } },
    }),
  );
  await page.route("**/api/presigned-url/upload", (route) =>
    route.fulfill({
      json: {
        url: "http://127.0.0.1:4173/failed-direct-upload",
        required_headers: { "Content-Type": "text/plain" },
        expires_at: "2026-10-23T12:00:00Z",
      },
    }),
  );
  await page.route("**/failed-direct-upload", (route) => route.abort("failed"));
  let proxyRequests = 0;
  await page.route("**/api/stream/upload?*", (route) => {
    proxyRequests++;
    return route.fulfill({ status: 201, json: { key: "retry.txt" } });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByLabel("Upload files", { exact: true }).setInputFiles({
    name: "retry.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("retry payload"),
  });
  await expect(page.getByRole("button", { name: "Retry through backend" })).toBeVisible();
  expect(proxyRequests).toBe(0);
  await page.getByRole("button", { name: "Retry through backend" }).click();
  await expect(page.getByText("Upload complete", { exact: true })).toBeVisible();
  expect(proxyRequests).toBe(1);
  await expect(page.getByRole("button", { name: "Retry through backend" })).toHaveCount(0);
  await expect(page.locator(".transfer-item")).toHaveCount(1);
});

test("recursive folder deletion requires a reviewed preview and exact confirmation", async ({
  page,
}) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Folder fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.route("**/api/buckets/project-assets/folders/delete-preview?*", (route) =>
    route.fulfill({
      json: {
        preview_token: "8b962ad9-ed10-4ba9-a19f-9d30b0d4ef11",
        prefix: "documents/",
        count: 2,
        size: 1024,
        sample: ["documents/a.txt", "documents/nested/b.txt"],
        expires_at: new Date(Date.now() + 300000).toISOString(),
      },
    }),
  );
  let deletion: { prefix: string; confirmation: string; preview_token: string } | undefined;
  await page.route("**/api/buckets/project-assets/folders", (route) => {
    deletion = route.request().postDataJSON();
    return route.fulfill({
      json: {
        deleted: ["documents/a.txt", "documents/nested/b.txt"],
        errors: [],
      },
    });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page
    .getByRole("button", {
      name: "Delete folder and contents documents/",
      exact: true,
    })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Delete folder and contents?",
  });
  await expect(dialog.getByText("2 objects", { exact: true })).toBeVisible();
  await expect(dialog.getByText("documents/nested/b.txt", { exact: true })).toBeVisible();
  const remove = dialog.getByRole("button", {
    name: "Delete folder contents",
    exact: true,
  });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type the complete folder prefix to confirm").fill("documents");
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type the complete folder prefix to confirm").fill("documents/");
  await remove.click();
  await expect(dialog).not.toBeVisible();
  expect(deletion).toEqual({
    prefix: "documents/",
    confirmation: "documents/",
    preview_token: "8b962ad9-ed10-4ba9-a19f-9d30b0d4ef11",
  });
});

test("version history restores data and permanently removes a marker with typed confirmation", async ({
  page,
}) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Version fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  let versions = [
    {
      key: "hello.txt",
      version_id: "v1",
      is_latest: false,
      is_delete_marker: false,
      size: 12,
      last_modified: "2026-10-20T10:00:00Z",
    },
    {
      key: "hello.txt",
      version_id: "marker",
      is_latest: true,
      is_delete_marker: true,
      size: 0,
      last_modified: "2026-10-21T10:00:00Z",
    },
  ];
  await page.route("**/api/buckets/project-assets/versions?*", (route) =>
    route.fulfill({
      json: {
        versions:
          new URL(route.request().url()).searchParams.get("deleted") === "true"
            ? versions.filter((version) => version.is_delete_marker && version.is_latest)
            : versions,
        next_key_marker: null,
        next_version_id_marker: null,
      },
    }),
  );
  let restored = false;
  await page.route("**/api/buckets/project-assets/versions/restore", (route) => {
    const body = route.request().postDataJSON();
    expect(body).toEqual({
      key: "hello.txt",
      versionId: "v1",
      confirmation: "hello.txt",
    });
    restored = true;
    versions = versions.map((version) => ({ ...version, is_latest: false }));
    versions.push({
      key: "hello.txt",
      version_id: "restored",
      is_latest: true,
      is_delete_marker: false,
      size: 12,
      last_modified: "2026-10-23T10:00:00Z",
    });
    return route.fulfill({
      status: 201,
      json: { key: "hello.txt", version_id: "restored" },
    });
  });
  await page.route("**/api/buckets/project-assets/versions", (route) => {
    const body = route.request().postDataJSON();
    expect(body.versionId).toBe("marker");
    expect(body.confirmation).toBe("hello.txt");
    versions = versions.filter((version) => version.version_id !== "marker");
    return route.fulfill({
      json: { deleted: true, key: "hello.txt", version_id: "marker" },
    });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "View deleted items", exact: true }).click();
  const deletedDialog = page.getByRole("dialog", { name: "Deleted items", exact: true });
  await expect(deletedDialog.getByLabel("View deleted items")).toBeChecked();
  await expect(deletedDialog.getByText("Delete marker", { exact: true })).toBeVisible();
  await expect(
    deletedDialog.getByRole("link", { name: "Download version v1", exact: true }),
  ).toHaveCount(0);
  await deletedDialog.getByRole("button", { name: "Choose version to restore" }).click();
  const dialog = page.getByRole("dialog", { name: "Object versions" });
  await expect(dialog.getByText("Delete marker", { exact: true })).toBeVisible();
  await expect(
    dialog.getByRole("link", { name: "Download version v1", exact: true }),
  ).toHaveAttribute("href", /versionId=v1/);
  await dialog.getByRole("button", { name: "Restore version v1", exact: true }).click();
  const restore = dialog.getByRole("button", {
    name: "Restore version",
    exact: true,
  });
  await expect(restore).toBeDisabled();
  await dialog.getByLabel("Type the complete object key to confirm").fill("hello.txt");
  await restore.click();
  await expect(
    dialog.getByText("Restored as a new current version. Previous versions were retained.", {
      exact: true,
    }),
  ).toBeVisible();
  expect(restored).toBe(true);
  await dialog
    .getByRole("button", {
      name: "Permanently delete version marker",
      exact: true,
    })
    .click();
  await expect(
    dialog.getByText("Removing a delete marker may make an earlier version visible again.", {
      exact: false,
    }),
  ).toBeVisible();
  await dialog.getByLabel("Type the complete object key to confirm").fill("hello.txt");
  await dialog.getByRole("button", { name: "Permanently delete version", exact: true }).click();
  await expect(dialog.getByText("Version permanently deleted.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Delete marker", { exact: true })).not.toBeVisible();
});

test("bucket refresh preserves an active upload and its location", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Refresh fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.route("**/api/buckets/project-assets/objects/metadata?*", (route) =>
    route.fulfill({ status: 404, json: { error: { message: "missing" } } }),
  );
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/stream/upload?*", async (route) => {
    await pending;
    await route.fulfill({ status: 201, json: { key: "documents/refresh.txt" } });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "documents", exact: true }).click();
  await page.getByLabel("Transfer through backend").check();
  await page.getByLabel("Upload files", { exact: true }).setInputFiles({
    name: "refresh.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("refresh fixture"),
  });
  await expect(page.getByTitle("Cancel upload", { exact: true })).toBeVisible();
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/buckets"));
  await page.getByTitle("Reload buckets", { exact: true }).click();
  await refreshed;
  await expect(page.getByRole("button", { name: "notes.txt", exact: true })).toBeVisible();
  await expect(page.getByTitle("Cancel upload", { exact: true })).toBeVisible();
  await expect(page.getByText("canceled", { exact: true })).not.toBeVisible();
  release();
  await expect(page.getByText("Upload complete", { exact: true })).toBeVisible();
});

test("closed mobile navigation leaves the tab order and restores toggle focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.request.post("/api/servers", {
    data: {
      name: "Keyboard fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Toggle buckets" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.focus();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest("#bucket-sidebar"))),
    ).toBe(false);
  }
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("metadata loads without fetching a preview and meaningful text has sufficient contrast", async ({
  page,
}) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Metadata fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  let previews = 0;
  await page.route("**/api/stream/download?*", (route) => {
    previews++;
    return route.fulfill({ contentType: "text/plain", body: "preview contents" });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  const ratio = await page
    .locator(".date-cell")
    .first()
    .evaluate((element) => {
      const color =
        getComputedStyle(element)
          .color.match(/[\d.]+/g)
          ?.slice(0, 3)
          .map(Number) ?? [];
      const luminance = color
        .map((v) => v / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      return 1.05 / (luminance + 0.05);
    });
  expect(ratio).toBeGreaterThanOrEqual(4.5);
  const buttonContrast = await page
    .locator(".button.primary")
    .first()
    .evaluate((element) => {
      const style = getComputedStyle(element);
      const luminance = (color: string) =>
        (
          color
            .match(/[\d.]+/g)
            ?.slice(0, 3)
            .map(Number) ?? []
        )
          .map((v) => v / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const foreground = luminance(style.color);
      const background = luminance(style.backgroundColor);
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
  expect(buttonContrast).toBeGreaterThanOrEqual(4.5);

  await page.getByTitle("Object metadata", { exact: true }).first().click();
  await expect(page.getByText("text/plain", { exact: true })).toBeVisible();
  expect(previews).toBe(0);
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  await expect(page.getByText("preview contents", { exact: true })).toBeVisible();
  expect(previews).toBe(1);
});

test("copied S3 URIs omit the server name and stale signed links do not reopen dialogs", async ({
  page,
  context,
  browserName,
}) => {
  if (browserName === "chromium")
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.request.post("/api/servers", {
    data: {
      name: "URI fixture",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByTitle("Copy S3 path", { exact: true }).click();
  if (browserName === "chromium")
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("s3://project-assets/");
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/presigned-url/download", async (route) => {
    await pending;
    await route.fulfill({
      json: {
        url: "http://127.0.0.1:4173/old-link",
        expires_at: new Date().toISOString(),
        required_headers: {},
      },
    });
  });
  const requested = page.waitForRequest("**/api/presigned-url/download");
  await page.getByTitle("Copy presigned URL", { exact: true }).first().click();
  await requested;
  await page.getByRole("button", { name: "documents", exact: true }).click();
  const responded = page.waitForResponse("**/api/presigned-url/download");
  release();
  await responded;
  await expect(page.getByRole("button", { name: "notes.txt", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).not.toBeVisible();
});

test("sidebar groups buckets by server and opens a bucket on another server", async ({ page }) => {
  const ids: string[] = [];
  for (const name of ["Development", "Production"]) {
    const response = await page.request.post("/api/servers", {
      data: {
        name,
        endpoint_url: "http://127.0.0.1:9000",
        region: "us-east-1",
        access_key: "fixture",
        secret_key: "fixture-secret",
        force_path_style: true,
      },
    });
    ids.push((await response.json()).id);
  }
  await page.goto("/");
  const navigation = page.getByRole("navigation", { name: "Buckets" });
  await expect.poll(() => page.getByLabel("Select S3 server").inputValue()).toMatch(/.+/);
  const selectedId = await page.getByLabel("Select S3 server").inputValue();
  const targetIndex = selectedId === ids[0] ? 1 : 0;
  const targetName = ["Development", "Production"][targetIndex];
  const targetGroup = navigation.getByRole("region", { name: targetName, exact: true });
  await expect(
    targetGroup.getByRole("button", { name: "project-assets", exact: true }),
  ).toHaveCount(0);
  await targetGroup.getByRole("button", { name: targetName }).click();
  await navigation
    .getByRole("region", { name: targetName, exact: true })
    .getByRole("button", { name: "project-assets", exact: true })
    .click();
  await expect(page.getByLabel("Select S3 server")).toHaveValue(ids[targetIndex]);
  await expect(page.getByRole("heading", { name: "project-assets." })).toBeVisible();
  await expect(page.getByRole("button", { name: "hello.txt", exact: true })).toBeVisible();
});

test("multi-file uploads queue behind four active workers", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Queue",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.route("**/api/buckets/project-assets/objects/metadata?*", (route) =>
    route.fulfill({ status: 404, json: { error: { message: "Missing" } } }),
  );
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let active = 0;
  let peak = 0;
  await page.route("**/api/stream/upload?*", async (route) => {
    active++;
    peak = Math.max(peak, active);
    await pending;
    active--;
    await route.fulfill({ status: 201, json: {} });
  });
  await page.getByLabel("Transfer through backend").check();
  try {
    await page.getByLabel("Upload files", { exact: true }).setInputFiles(
      Array.from({ length: 6 }, (_, index) => ({
        name: `queue-${index}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from("queued"),
      })),
    );
    await expect.poll(() => active).toBe(4);
    await expect(page.getByText("Queued", { exact: true })).toHaveCount(2);
    const canceled = page.locator(".transfer-item").filter({ hasText: "queue-5.txt" });
    await canceled.getByTitle("Cancel upload").click();
    await expect(canceled.getByText("Upload canceled", { exact: true })).toBeVisible();
    release();
    await expect(page.getByText("Upload complete", { exact: true })).toHaveCount(5);
    expect(peak).toBe(4);
  } finally {
    release();
  }
});

test("editing an endpoint disables retries for the previous destination", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Destination",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.route("**/api/buckets/project-assets/objects/metadata?*", (route) =>
    route.fulfill({ status: 404, json: {} }),
  );
  await page.route("**/api/presigned-url/upload", (route) =>
    route.fulfill({
      json: {
        url: "http://127.0.0.1:4173/failed-direct-upload",
        required_headers: {},
        expires_at: "2026-10-30T12:00:00Z",
      },
    }),
  );
  await page.route("**/failed-direct-upload", (route) => route.abort("failed"));
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByLabel("Upload files", { exact: true }).setInputFiles({
    name: "destination.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("private"),
  });
  await expect(page.getByRole("button", { name: "Retry through backend" })).toBeEnabled();
  await page.getByRole("button", { name: "Manage servers" }).click();
  await page.getByRole("button", { name: "Destination us-east-1" }).click();
  await page.getByLabel("Endpoint URL").fill("http://127.0.0.1:9001");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(
    page.getByRole("button", { name: "Configuration changed; select the file again" }),
  ).toBeDisabled();
});

test("partial deletion keeps full failure details available until dismissed", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Deletion",
      endpoint_url: "http://127.0.0.1:9000",
      region: "us-east-1",
      access_key: "fixture",
      secret_key: "fixture-secret",
      force_path_style: true,
    },
  });
  await page.route("**/api/buckets/project-assets/objects", (route) =>
    route.fulfill({
      json: {
        deleted: [],
        errors: [{ key: "hello.txt", code: "AccessDenied" }],
      },
    }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByTitle("Delete hello.txt", { exact: true }).click();
  await page.getByRole("button", { name: "Delete objects", exact: true }).click();
  const results = page.getByRole("dialog", { name: "Deletion results" });
  await expect(results).toContainText("hello.txt (AccessDenied)");
  await expect(results).toContainText("0 deleted; 1 failed or unconfirmed.");
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(audit.violations).toEqual([]);
  await page.getByRole("button", { name: "Close results" }).click();
  await expect(results).not.toBeVisible();
});

test("a direct bucket opens at its configured prefix", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Scoped storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser-access",
      secret_key: "browser-secret",
      direct_buckets: [{ name: "project-assets", prefix: "documents/" }],
    },
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await expect(page.getByRole("button", { name: "notes.txt", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Parent folder" })).toHaveCount(0);
});

test("a favorite survives reload and can be opened or removed", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Favorite storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser-access",
      secret_key: "browser-secret",
    },
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "documents", exact: true }).click();
  const favorite = page.getByRole("button", { name: "Favorite this location" });
  await favorite.click();
  await expect(favorite).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  const favorites = page.getByRole("navigation", { name: "Favorites" });
  await favorites.getByRole("button", { name: /^project-assets\/documents\// }).click();
  await expect(page.getByRole("button", { name: "notes.txt", exact: true })).toBeVisible();
  await expect(favorite).toHaveAttribute("aria-pressed", "true");
  await favorites
    .getByRole("button", { name: "Remove favorite project-assets/documents/" })
    .click();
  await expect(favorites).toHaveCount(0);
  await expect(favorite).toHaveAttribute("aria-pressed", "false");
});

test("viewer controls prevent writes while keeping object inspection available", async ({
  page,
}) => {
  const response = await page.request.post("/api/servers", {
    data: {
      name: "Read only",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "reader",
      secret_key: "secret",
    },
  });
  const server = await response.json();
  await page.route("**/api/access", (route) =>
    route.fulfill({
      json: { grants: [{ role: "viewer", serverId: server.id, bucket: "project-assets" }] },
    }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await expect(page.getByRole("button", { name: "Manage servers" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Upload files" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "New folder" })).toBeDisabled();
  await page.getByRole("button", { name: "hello.txt", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Copy presigned URL", exact: true }).last(),
  ).toBeDisabled();
  await expect(page.getByRole("link", { name: "Download", exact: true })).toBeVisible();
});

test("a workspace administrator can inspect audit events", async ({ page }) => {
  await page.route("**/api/access", (route) =>
    route.fulfill({ json: { grants: [{ role: "admin" }] } }),
  );
  await page.route("**/api/audit", (route) =>
    route.fulfill({
      json: {
        events: [
          {
            id: "audit-fixture",
            created_at: "2026-11-20T12:00:00.000Z",
            issuer: "https://identity.example.org/realms/test",
            subject: "operator-subject",
            operation: "POST /api/presigned-url/download",
            server_id: "managed:primary",
            bucket: "documents",
            outcome: "link-issued",
          },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Workspace audit" }).click();
  const audit = page.getByRole("dialog", { name: "Workspace audit" });
  await expect(audit.getByRole("cell", { name: "operator-subject" })).toBeVisible();
  await expect(audit.getByRole("cell", { name: "link-issued" })).toBeVisible();
  await expect(audit.getByRole("cell", { name: "audit-fixture" })).toBeVisible();
});

test("a protected upload signs with the observed destination condition", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Protected storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  await page.route("**/api/servers", async (route) => {
    const result = await route.fetch();
    const servers = await result.json();
    await route.fulfill({
      json: servers.map((server: object) => ({ ...server, conditional_writes: true })),
    });
  });
  await page.route("**/api/buckets/*/objects/metadata?*", (route) =>
    route.fulfill({ status: 404, json: { error: { message: "Object not found" } } }),
  );
  await page.route("**/api/presigned-url/upload", (route) =>
    route.fulfill({
      json: {
        url: "http://127.0.0.1:4173/protected-upload",
        required_headers: { "If-None-Match": "*" },
      },
    }),
  );
  await page.route("**/protected-upload", (route) => route.fulfill({ status: 412 }));
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await expect(page.getByRole("button", { name: "Upload files", exact: true })).toBeEnabled();
  const signing = page.waitForRequest("**/api/presigned-url/upload");
  const upload = page.waitForRequest("**/protected-upload");
  await page.locator('input[type="file"]').setInputFiles({
    name: "new.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("hello"),
  });
  expect((await signing).headers()["if-none-match"]).toBe("*");
  expect((await upload).headers()["if-none-match"]).toBe("*");
  await expect(page.getByText("Upload conflict.", { exact: false })).toBeVisible();
});

test("copy an object to a second bucket through the protected copy dialog", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Copy storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  await page.route("**/api/servers", async (route) => {
    const result = await route.fetch();
    const servers = await result.json();
    await route.fulfill({
      json: servers.map((server: object) => ({ ...server, conditional_copy: true })),
    });
  });
  await page.route("**/api/buckets/project-assets/objects/copy", (route) =>
    route.fulfill({ status: 201, json: { bucket: "backups", key: "archive/hello.txt" } }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "Copy object hello.txt" }).click();
  const dialog = page.getByRole("dialog", { name: "Copy object" });
  await dialog.getByLabel("Destination bucket").selectOption("backups");
  await dialog.getByLabel("Destination key").fill("archive/hello.txt");
  const saving = page.waitForRequest("**/api/buckets/project-assets/objects/copy");
  await dialog.getByRole("button", { name: "Copy object" }).click();
  expect((await saving).postDataJSON()).toEqual({
    key: "hello.txt",
    destination: { bucket: "backups", key: "archive/hello.txt" },
  });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Copied to backups/archive/hello.txt")).toBeVisible();
});

test("rename displays both keys when the copy succeeds and the source stays", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Rename storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  await page.route("**/api/servers", async (route) => {
    const result = await route.fetch();
    const servers = await result.json();
    await route.fulfill({
      json: servers.map((server: object) => ({
        ...server,
        conditional_copy: true,
        conditional_writes: true,
      })),
    });
  });
  await page.route("**/api/buckets/project-assets/objects/rename", (route) =>
    route.fulfill({
      json: {
        source: { bucket: "project-assets", key: "hello.txt" },
        destination: { bucket: "project-assets", key: "renamed.txt" },
        source_status: "retained",
      },
    }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "Rename object hello.txt" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename object" });
  await expect(dialog.getByLabel("Destination bucket")).toHaveCount(0);
  await dialog.getByLabel("Destination key").fill("renamed.txt");
  const saving = page.waitForRequest("**/api/buckets/project-assets/objects/rename");
  await dialog.getByRole("button", { name: "Rename object" }).click();
  expect((await saving).postDataJSON()).toEqual({
    key: "hello.txt",
    destination: { bucket: "project-assets", key: "renamed.txt" },
  });
  await expect(page.getByRole("alert")).toHaveText(
    /Copy succeeded: project-assets\/renamed\.txt\. Source kept: project-assets\/hello\.txt\./,
  );
});

test("batch copy displays each file outcome to an operator", async ({ page }) => {
  const response = await page.request.post("/api/servers", {
    data: {
      name: "Batch storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  const server = await response.json();
  await page.route("**/api/servers", async (route) => {
    const result = await route.fetch();
    const servers = await result.json();
    await route.fulfill({
      json: servers.map((item: object) => ({ ...item, conditional_copy: true })),
    });
  });
  await page.route("**/api/access", (route) =>
    route.fulfill({
      json: {
        grants: [
          { role: "viewer", serverId: server.id, bucket: "project-assets" },
          { role: "operator", serverId: server.id, bucket: "backups" },
        ],
      },
    }),
  );
  await page.route("**/api/buckets/project-assets/objects/copy-batch", (route) =>
    route.fulfill({
      json: {
        items: [
          { sourceKey: "hello.txt", destinationKey: "archive/hello.txt", outcome: "copied" },
          { sourceKey: "photo.png", destinationKey: "archive/photo.png", outcome: "conflict" },
        ],
      },
    }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("checkbox", { name: "Select all files on this page" }).check();
  await page.getByRole("button", { name: "Copy (2)", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Copy selected files" });
  await expect(dialog.getByLabel("Destination bucket")).toHaveValue("backups");
  await dialog.getByLabel("Destination prefix").fill("archive/");
  const request = page.waitForRequest("**/api/buckets/project-assets/objects/copy-batch");
  await dialog.getByRole("button", { name: "Copy 2 files" }).click();
  expect((await request).postDataJSON()).toEqual({
    keys: ["hello.txt", "photo.png"],
    sourcePrefix: "",
    destination: { bucket: "backups", prefix: "archive/" },
  });
  await expect(dialog.getByRole("status")).toHaveText("1 of 2 copied to backups.");
  await expect(dialog.getByRole("row", { name: /photo\.png.*Conflict/ })).toBeVisible();
  await expect(dialog.getByRole("row", { name: /hello\.txt.*Copied/ })).toBeVisible();
});

test("desktop upload resume sends only the missing part", async ({ page }) => {
  const response = await page.request.post("/api/servers", {
    data: {
      name: "Resume storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  expect(response.ok()).toBeTruthy();
  const partSize = 8 * 1024 * 1024;
  const original = Buffer.alloc(partSize + 1, 97);
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
  const fingerprint = hash(
    Buffer.concat([hash(original.subarray(0, partSize)), hash(original.subarray(partSize))]),
  ).toString("hex");
  await page.route("**/api/access", (route) =>
    route.fulfill({ json: { grants: null, resumableUploads: true } }),
  );
  await page.route("**/api/resumable-uploads", (route) =>
    route.fulfill({
      json: [
        {
          id: "saved",
          bucket: "project-assets",
          key: "original.txt",
          size: original.length,
          partSize,
          fingerprint,
          expiresAt: Date.now() + 60000,
        },
      ],
    }),
  );
  await page.route("**/api/resumable-uploads/saved/status", (route) =>
    route.fulfill({ json: { parts: [1] } }),
  );
  const uploaded: string[] = [];
  await page.route("**/api/resumable-uploads/saved/part?*", (route) => {
    uploaded.push(new URL(route.request().url()).searchParams.get("number") ?? "");
    return route.fulfill({ json: {} });
  });
  await page.route("**/api/resumable-uploads/saved/complete", (route) =>
    route.fulfill({ json: {} }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "Resumable uploads" }).click();
  const input = page.getByLabel("Choose the same file to resume original.txt");
  await expect(input).toBeEnabled();
  await input.setInputFiles({
    name: "different.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("different"),
  });
  await expect(page.getByRole("alert")).toHaveText("Choose the original nonempty file.");
  await input.setInputFiles({ name: "original.txt", mimeType: "text/plain", buffer: original });
  await expect(page.getByRole("dialog").getByRole("status")).toHaveText("Upload complete.");
  expect(uploaded).toEqual(["2"]);
});

test("object inspector displays a stored checksum verification result", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Checksum storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  await page.route("**/api/servers", async (route) => {
    const result = await route.fetch();
    const servers = await result.json();
    await route.fulfill({
      json: servers.map((server: object) => ({ ...server, verify_checksums: true })),
    });
  });
  let integrity = "verified";
  await page.route("**/api/buckets/project-assets/objects/checksum?*", (route) =>
    route.fulfill({ json: { integrity } }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "hello.txt", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const verify = dialog.getByRole("button", { name: "Verify stored checksum" });
  await verify.click();
  await expect(dialog.getByRole("status")).toHaveText("SHA-256 verified");
  integrity = "unavailable";
  await verify.click();
  await expect(dialog.getByRole("status")).toHaveText("Checksum unavailable for this object");
});

test("storage inspection shows available sections when lifecycle access is denied", async ({
  page,
}) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Inspection storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  await page.route("**/api/buckets/project-assets/settings", (route) =>
    route.fulfill({
      json: {
        versioning: { status: "available", data: { state: "Enabled" } },
        lifecycle: { status: "denied" },
      },
    }),
  );
  await page.route("**/api/buckets/project-assets/objects/tags?*", (route) =>
    route.fulfill({
      json: { status: "available", data: [{ key: "team", value: "storage" }] },
    }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "Bucket settings" }).click();
  const settings = page.getByRole("dialog", { name: "Bucket settings" });
  await expect(settings.getByRole("region", { name: "Versioning" })).toContainText("Enabled");
  await expect(settings.getByRole("region", { name: "Lifecycle rules" })).toContainText(
    "do not have permission",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "hello.txt", exact: true }).click();
  const inspector = page.getByRole("dialog");
  await inspector.getByRole("button", { name: "Show object tags" }).click();
  const tags = inspector.getByRole("region", { name: "Object tags" });
  await expect(tags).toContainText("team");
  await expect(tags).toContainText("storage");
});

test("a partial prefix report exposes its limits in the downloaded CSV", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Report storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  await page.route("**/api/buckets/project-assets/prefix-report?*", (route) => {
    expect(new URL(route.request().url()).searchParams.get("prefix")).toBe("documents/");
    return route.fulfill({
      json: {
        generatedAt: "2026-11-29T10:00:00.000Z",
        incomplete: "object_limit",
        totalBytes: "42",
        unknownSizes: 0,
        objects: [
          { key: "documents/notes.txt", size: 42, modified: null, storageClass: "STANDARD" },
        ],
      },
    });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "documents", exact: true }).click();
  await page.getByRole("button", { name: "Prefix report" }).click();
  const dialog = page.getByRole("dialog", { name: "Prefix report" });
  await expect(dialog.getByRole("status")).toHaveText(
    "Partial report. The object limit was reached.",
  );
  const pending = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download CSV" }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("stiva-prefix-report.csv");
  let csv = "";
  for await (const chunk of await download.createReadStream()) csv += chunk.toString();
  expect(csv).toContain('"documents/notes.txt","42","","STANDARD","documents/","object_limit"');
});

test("inventory displays a snapshot and links its destination files", async ({ page }) => {
  await page.request.post("/api/servers", {
    data: {
      name: "Inventory storage",
      endpoint_url: "http://127.0.0.1:9000",
      access_key: "browser",
      secret_key: "secret",
    },
  });
  await page.route("**/api/buckets/project-assets/settings", (route) =>
    route.fulfill({
      json: {
        versioning: { status: "available", data: { state: "Unversioned" } },
        lifecycle: { status: "available", data: [] },
      },
    }),
  );
  const key = "project-assets/daily/2026-11-29T10-00Z/manifest.json";
  const file = "project-assets/daily/data/example.csv.gz";
  await page.route("**/api/buckets/project-assets/inventory?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("bucket")).toBe("backups");
    expect(query.get("key")).toBe(key);
    return route.fulfill({
      json: {
        sourceBucket: "project-assets",
        destinationBucket: "backups",
        snapshotAt: "2026-11-29T10:00:00.000Z",
        format: "CSV",
        schema: "Bucket, Key",
        files: [{ key: file, size: 42 }],
      },
    });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Buckets" })
    .getByRole("button", { name: "project-assets" })
    .click();
  await page.getByRole("button", { name: "Bucket settings" }).click();
  await page.getByRole("button", { name: "Open S3 Inventory" }).click();
  const dialog = page.getByRole("dialog", { name: "S3 Inventory" });
  await dialog.getByLabel("Inventory destination bucket").fill("backups");
  await dialog.getByLabel("Manifest key").fill(key);
  await dialog.getByRole("button", { name: "Read manifest" }).click();
  await expect(dialog.locator("time")).toHaveAttribute("datetime", "2026-11-29T10:00:00.000Z");
  const url = await dialog.getByRole("link", { name: file }).getAttribute("href");
  const query = new URL(url ?? "", "http://localhost").searchParams;
  expect(query.get("bucket")).toBe("backups");
  expect(query.get("key")).toBe(file);
});
