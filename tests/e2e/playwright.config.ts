import { defineConfig } from "playwright/test";

// The e2e drives the client build served by tests/e2e/serve.ts (port 4517, /api proxied
// to the live backend on 3535). Nothing here starts a server: both must already be up.
export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts/,
  outputDir: "/tmp/darkroom-editor-e2e/results",
  timeout: 120_000,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:4517",
    viewport: { width: 1440, height: 900 },
    video: "on",
    // When the installed playwright wants a browser revision that is not downloaded,
    // point it at one that is (E2E_CHROMIUM=/path/to/chrome-headless-shell).
    launchOptions: process.env.E2E_CHROMIUM ? { executablePath: process.env.E2E_CHROMIUM } : {},
  },
});
