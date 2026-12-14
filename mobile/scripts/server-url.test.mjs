import assert from "node:assert/strict";
import { test } from "node:test";

import { serverUrlFromEnv } from "./write-www.mjs";

// capacitor.config.ts reads process.env when it is loaded; each load gets a
// fresh copy so the environment of one case does not leak into the next.
let loads = 0;
async function loadCapacitorConfig(env) {
  const saved = { APP_SERVER_URL: process.env.APP_SERVER_URL, MIKE_SERVER_URL: process.env.MIKE_SERVER_URL };
  for (const key of Object.keys(saved)) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    const { default: config } = await import(`../capacitor.config.ts?load=${(loads += 1)}`);
    return config;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("when neither env var is set, capacitor.config.ts omits server.url to boot the signed local bundle", async () => {
  assert.equal(serverUrlFromEnv({}), null);
  const config = await loadCapacitorConfig({});
  assert.equal(config.webDir, "www");
  assert.equal(config.server?.url, undefined);
  assert.equal(config.server?.errorPath, "offline.html");
  assert.equal(config.appId, "news.choir.scripta");
  assert.equal(config.appName, "Scripta");
});

const OVERRIDE_CASES = [
  ["the older MIKE_SERVER_URL alone still works", { MIKE_SERVER_URL: "https://old.example/" }, "https://old.example"],
  ["APP_SERVER_URL alone", { APP_SERVER_URL: "https://new.example" }, "https://new.example"],
  ["both: APP_SERVER_URL wins", { APP_SERVER_URL: "https://new.example", MIKE_SERVER_URL: "https://old.example" }, "https://new.example"],
  ["an empty APP_SERVER_URL falls back to MIKE_SERVER_URL", { APP_SERVER_URL: "", MIKE_SERVER_URL: "https://old.example" }, "https://old.example"],
  ["whitespace-only APP_SERVER_URL falls back to null", { APP_SERVER_URL: "   ", MIKE_SERVER_URL: "   " }, null],
];

for (const [name, env, expected] of OVERRIDE_CASES) {
  test(`optional server override, ${name}`, async () => {
    assert.equal(serverUrlFromEnv(env), expected);
    const config = await loadCapacitorConfig(env);
    assert.equal(config.server?.url, expected ?? undefined);
  });
}

for (const bad of ["not a url", "javascript:alert(1)", "file:///etc/passwd", "ftp://example.com", "https://user:pass@example.com"]) {
  test(`invalid or unsafe server URL is refused: ${bad}`, async () => {
    assert.throws(() => serverUrlFromEnv({ APP_SERVER_URL: bad }));
    await assert.rejects(() => loadCapacitorConfig({ APP_SERVER_URL: bad }));
  });
}
