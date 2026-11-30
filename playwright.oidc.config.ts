import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/oidc",
  outputDir: "test-results/oidc-artifacts",
  workers: 1,
  timeout: 60000,
  // Login credentials and session cookies must not enter test artifacts.
  use: {
    ...devices["Desktop Chrome"],
    trace: "off",
    screenshot: "off",
    video: "off",
    ignoreHTTPSErrors:
      process.env.STIVA_OIDC_LOCAL_TLS === "1" &&
      process.env.STIVA_OIDC_URL === "https://localhost:18443",
  },
});
