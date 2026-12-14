import { defineConfig, devices } from "@playwright/test";

const selectedBrowser = process.env.CHAT_E2E_BROWSER ?? "chromium";

const ALL_PROJECTS = [
    {
        name: "chromium",
        use: { ...devices["Desktop Chrome"] },
    },
    {
        name: "firefox",
        use: { ...devices["Desktop Firefox"] },
    },
    {
        name: "webkit",
        use: { ...devices["Desktop Safari"] },
    },
];

const projects =
    selectedBrowser === "all"
        ? ALL_PROJECTS
        : ALL_PROJECTS.filter((p) => p.name === selectedBrowser);

if (projects.length === 0) {
    throw new Error(
        `Invalid CHAT_E2E_BROWSER="${selectedBrowser}". Expected chromium, firefox, webkit, or all.`,
    );
}

/**
 * Isolated Playwright config for the real-crypto, two-home encrypted chat
 * acceptance suite (`e2e/chat/`). Booted against `infra/matrix-local` + two
 * identity-bridge backends + production `next start` via `scripts/chat-e2e.sh`.
 */
export default defineConfig({
    testDir: "./e2e/chat",
    fullyParallel: false,
    workers: 1,
    timeout: 240_000,
    forbidOnly: !!process.env.CI,
    expect: { timeout: 20_000 },
    retries: 0,
    reporter: process.env.CI
        ? [
              ["github"],
              ["list"],
              ["html", { open: "never", outputFolder: "playwright-report-chat" }],
          ]
        : "list",
    use: {
        baseURL: process.env.CHAT_E2E_HOME_A_URL ?? "http://localhost:3100",
        trace: "retain-on-failure",
        screenshot: "only-on-failure",
    },
    projects,
});
