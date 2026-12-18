import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createApp } from "./app.ts";
import { DashboardStore } from "./config.ts";
import { loadProviders } from "./registry.ts";
import { SettingsStore } from "./settings.ts";

const root = resolve(import.meta.dirname, "..");
const env = process.env;

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

/**
 * A fingerprint of the code being served. Open pages reload when it changes, so it
 * must change on every deploy that alters behaviour and on nothing else.
 */
function sourceHash(dirs: string[]): string {
  const hash = createHash("sha256");
  for (const dir of dirs) {
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
    for (const file of files) hash.update(file.slice(root.length)).update(readFileSync(file));
  }
  return hash.digest("hex").slice(0, 12);
}

const require = createRequire(import.meta.url);
const fontsDir = join(dirname(require.resolve("@fontsource/varela-round/package.json")), "files");

const providers = await loadProviders(join(root, "src", "widgets"));
const settings = new SettingsStore(join(resolve(env.DATA_DIR ?? join(root, ".data")), "settings.json"), env, log);
const store = new DashboardStore(
  resolve(env.DASHBOARDS_DIR ?? join(root, "dashboards")),
  { get: () => settings.variables(), stamp: () => settings.stamp() },
  log,
);

const app = createApp({
  store,
  providers,
  webDir: join(root, "web"),
  fontsDir,
  cacheDir: resolve(env.CACHE_DIR ?? join(root, ".cache")),
  buildId: sourceHash([join(root, "src"), join(root, "web")]),
  userAgent: env.HTTP_USER_AGENT || "ochre-economy-dashboard",
  defaultDashboard: env.DEFAULT_DASHBOARD || undefined,
  settings,
  managementHost: env.MANAGEMENT_HOST || undefined,
  log,
});

const port = Number(env.PORT ?? 8000);
const server = createServer(app);
server.listen(port, () => {
  const { dashboards, errors } = store.load();
  log(`listening on :${port}; widgets with server data: ${[...providers.keys()].join(", ") || "none"}`);
  log(`dashboards: ${[...dashboards.keys()].join(", ") || "none"}${errors.size ? `; broken: ${[...errors.keys()].join(", ")}` : ""}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
