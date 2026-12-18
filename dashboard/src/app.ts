import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { DataCache } from "./cache.ts";
import type { Dashboard, DashboardStore, WidgetConfig } from "./config.ts";
import { checkFeed, webAddress, type SettingsStore } from "./settings.ts";
import { SettingsError, type WidgetContext, type WidgetProvider } from "./types.ts";

export interface AppOptions {
  store: DashboardStore;
  providers: Map<string, WidgetProvider>;
  /** Directory of the browser half (index.html, core/, widgets/). */
  webDir: string;
  /** Directory holding the bundled font files. */
  fontsDir: string;
  /** Root for per-widget on-disk caches. */
  cacheDir: string;
  /** Identifies this build; part of the version the browser watches to know when to reload. */
  buildId: string;
  userAgent: string;
  defaultDashboard?: string;
  /** Household settings edited at /manage. Without it the management page is not served. */
  settings?: SettingsStore;
  /**
   * The hostname the management page is served on; its root opens the page. Management
   * is refused under any other name except localhost.
   */
  managementHost?: string;
  log(message: string): void;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The current date in a zone, YYYY-MM-DD. */
function today(timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function createApp(opts: AppOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const cache = new DataCache();

  function send(res: ServerResponse, status: number, body: string | Uint8Array, headers: Record<string, string>): void {
    res.writeHead(status, { "Cache-Control": "no-cache", ...headers });
    res.end(body);
  }

  function json(res: ServerResponse, status: number, value: unknown): void {
    send(res, status, JSON.stringify(value), { "Content-Type": MIME[".json"]! });
  }

  function version(): string {
    return `${opts.buildId}-${opts.store.load().hash}`;
  }

  /** Serve a file from under `root`, refusing anything that resolves outside it. */
  async function file(
    res: ServerResponse,
    root: string,
    relative: string,
    maxAge = 0,
    extra: Record<string, string> = {},
  ): Promise<void> {
    const base = resolve(root);
    const target = resolve(base, relative);
    if (target !== base && !target.startsWith(base + sep)) throw new HttpError(404, "not found");
    const type = MIME[extname(target).toLowerCase()];
    if (!type) throw new HttpError(404, "not found");
    let body: Buffer;
    try {
      body = await readFile(target);
    } catch {
      throw new HttpError(404, "not found");
    }
    const headers: Record<string, string> = { "Content-Type": type, ...extra };
    if (maxAge > 0) headers["Cache-Control"] = `public, max-age=${maxAge}, immutable`;
    send(res, 200, body, headers);
  }

  function dashboard(name: string): Dashboard {
    const loaded = opts.store.load();
    const found = loaded.dashboards.get(name);
    if (found) return found;
    const broken = loaded.errors.get(name);
    if (broken) throw new HttpError(500, `dashboard "${name}" has a configuration error: ${broken}`);
    throw new HttpError(404, `no dashboard named "${name}"`);
  }

  function widget(dash: Dashboard, id: string): { config: WidgetConfig; provider: WidgetProvider } {
    const config = dash.widgets.find((w) => w.id === id);
    if (!config) throw new HttpError(404, `dashboard "${dash.name}" has no widget "${id}"`);
    const provider = opts.providers.get(config.type);
    if (!provider) throw new HttpError(404, `widget type "${config.type}" has no server data`);
    return { config, provider };
  }

  function context(dash: Dashboard, config: WidgetConfig): WidgetContext {
    const cacheDir = join(opts.cacheDir, config.type);
    return {
      dashboard: { name: dash.name, timezone: dash.timezone, locale: dash.locale },
      widgetId: config.id,
      get cacheDir() {
        mkdirSync(cacheDir, { recursive: true });
        return cacheDir;
      },
      async fetch(url, init) {
        const response = await fetch(url, {
          headers: { "User-Agent": opts.userAgent, ...init?.headers },
          signal: AbortSignal.timeout(init?.timeoutMs ?? 15_000),
        });
        // Never echo the URL: calendar feed addresses are secrets.
        if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
        return response;
      },
      log: (message) => opts.log(`${dash.name}/${config.id}: ${message}`),
    };
  }

  /** What the browser needs to lay the page out. Settings pass through the provider's filter. */
  function describe(dash: Dashboard): unknown {
    return {
      name: dash.name,
      title: dash.title,
      timezone: dash.timezone,
      locale: dash.locale,
      scale: dash.scale,
      grid: dash.grid,
      version: version(),
      widgets: dash.widgets.map((w) => {
        const provider = opts.providers.get(w.type);
        // Settings of a browser-only widget (one with an element but no provider) are public by
        // design. Anything else is withheld unless its provider releases it: a misspelled type
        // must not hand a calendar address to the browser.
        let settings: unknown = {};
        let error: string | undefined;
        if (!provider) {
          if (existsSync(join(opts.webDir, "widgets", `${w.type}.js`))) settings = w.settings;
          else error = `there is no widget type "${w.type}"`;
        } else {
          try {
            const parsed = provider.parseSettings(w.settings);
            settings = provider.clientSettings?.(parsed) ?? {};
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }
        }
        return {
          id: w.id,
          type: w.type,
          area: w.area,
          layer: w.layer,
          panel: w.panel,
          refreshSeconds: w.refreshSeconds,
          hasData: Boolean(provider?.load),
          settings,
          error,
        };
      }),
    };
  }

  function index(res: ServerResponse): void {
    const loaded = opts.store.load();
    const preferred = opts.defaultDashboard ?? (loaded.dashboards.size === 1 ? [...loaded.dashboards.keys()][0] : undefined);
    if (preferred && loaded.dashboards.has(preferred)) {
      res.writeHead(302, { Location: `/d/${preferred}`, "Cache-Control": "no-cache" });
      res.end();
      return;
    }
    const items = [...loaded.dashboards.values()]
      .map((d) => `<li><a href="/d/${d.name}">${escapeHtml(d.title)}</a></li>`)
      .concat([...loaded.errors].map(([n, e]) => `<li>${escapeHtml(n)}: ${escapeHtml(e)}</li>`));
    send(res, 200, `<!doctype html><meta charset="utf-8"><title>Dashboards</title><ul>${items.join("")}</ul>`, {
      "Content-Type": MIME[".html"]!,
    });
  }

  /**
   * Refuse writes that a page on another site could have triggered. There is no login
   * (this is a home-network tool), so without this any web page open on a household
   * computer could silently change the settings.
   */
  /**
   * Management answers only under its own hostname (or localhost). Without this, a hostile
   * site could point a name of its own at this server's address (DNS rebinding) and the
   * browser would treat its requests as same-origin.
   */
  function requireManagementHost(req: IncomingMessage): void {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    const allowed = ["localhost", "127.0.0.1", "[::1]", opts.managementHost?.toLowerCase()];
    if (!allowed.includes(host)) {
      throw new HttpError(403, opts.managementHost ? `settings are managed at ${opts.managementHost}` : "settings are not managed under this name");
    }
  }

  function requireSameOrigin(req: IncomingMessage): void {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "send JSON");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined) {
      if (site !== "same-origin") throw new HttpError(403, "cross-site request refused");
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let host = "";
      try {
        host = new URL(origin).host;
      } catch {
        // falls through to the refusal below
      }
      if (host !== req.headers.host) throw new HttpError(403, "cross-site request refused");
    }
  }

  async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > 100_000) throw new HttpError(413, "request too large");
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new HttpError(400, "the request was not valid JSON");
    }
  }

  /** The management API. Calendar addresses go in but never come back out. */
  async function manage(req: IncomingMessage, res: ServerResponse, path: string, settings: SettingsStore): Promise<void> {
    requireManagementHost(req);
    if (path === "/api/manage/settings" && req.method === "GET") return json(res, 200, settings.view());
    if (path === "/api/manage/settings" && req.method === "PUT") {
      requireSameOrigin(req);
      try {
        return json(res, 200, settings.save(await readJson(req)));
      } catch (err) {
        if (err instanceof SettingsError) throw new HttpError(400, err.message);
        throw err;
      }
    }
    if (path === "/api/manage/check" && req.method === "POST") {
      requireSameOrigin(req);
      const body = ((await readJson(req)) ?? {}) as { id?: unknown; url?: unknown };
      let target = typeof body.id === "string" ? settings.calendarUrl(body.id) : undefined;
      if (typeof body.url === "string" && body.url.trim()) target = webAddress(body.url);
      if (!target || !/^https?:\/\//i.test(target)) return json(res, 200, { ok: false, problem: "Paste the calendar's iCal address first" });
      return json(res, 200, await checkFeed(target, opts.userAgent));
    }
    throw new HttpError(404, "not found");
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, "bad path");
    }

    if (opts.settings && path.startsWith("/api/manage/")) return manage(req, res, path, opts.settings);
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");

    if (opts.settings && path === "/manage") {
      requireManagementHost(req);
      // Never inside another site's frame: a framed page's clicks count as same-origin.
      return file(res, opts.webDir, "manage/index.html", 0, {
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "frame-ancestors 'none'",
      });
    }
    if (opts.settings && path === "/" && opts.managementHost && req.headers.host?.replace(/:\d+$/, "").toLowerCase() === opts.managementHost.toLowerCase()) {
      res.writeHead(302, { Location: "/manage", "Cache-Control": "no-cache" });
      res.end();
      return;
    }
    if (path === "/") return index(res);
    if (path === "/healthz") return json(res, 200, { ok: true });
    if (path === "/api/version") return json(res, 200, { version: version() });
    if (/^\/d\/[a-z0-9-]+$/.test(path)) return file(res, opts.webDir, "index.html");
    if (path.startsWith("/static/fonts/")) return file(res, opts.fontsDir, path.slice("/static/fonts/".length), 86_400);
    if (path.startsWith("/static/")) return file(res, opts.webDir, path.slice("/static/".length));

    const api = /^\/api\/dashboards\/([a-z0-9-]+)(?:\/widgets\/([a-z0-9-]+)\/(data|asset\/.+))?$/.exec(path);
    if (!api) throw new HttpError(404, "not found");
    const dash = dashboard(api[1]!);
    if (!api[2]) return json(res, 200, describe(dash));

    const { config, provider } = widget(dash, api[2]);
    const settings = provider.parseSettings(config.settings);
    const ctx = context(dash, config);

    if (api[3] === "data") {
      if (!provider.load) throw new HttpError(404, `widget type "${config.type}" has no server data`);
      const load = provider.load.bind(provider);
      // Keyed by what determines the result, so the same widget on two dashboards shares one upstream
      // fetch. The local date is part of it: nothing computed yesterday is served as today's.
      const key = createHash("sha256")
        .update(JSON.stringify([config.type, config.settings, dash.timezone, dash.locale, today(dash.timezone)]))
        .digest("hex");
      return json(res, 200, await cache.get(key, provider.ttlSeconds, () => load(settings, ctx)));
    }

    if (!provider.asset) throw new HttpError(404, "not found");
    const asset = await provider.asset(settings, ctx, api[3]!.slice("asset/".length), url.searchParams);
    if (!asset) throw new HttpError(404, "not found");
    const headers: Record<string, string> = { "Content-Type": asset.contentType };
    if (asset.maxAgeSeconds) headers["Cache-Control"] = `public, max-age=${asset.maxAgeSeconds}`;
    send(res, 200, asset.body, headers);
  }

  return (req, res) => {
    route(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 502;
      const message = err instanceof Error ? err.message : String(err);
      if (status >= 500) opts.log(`${req.method} ${req.url}: ${message}`);
      if (res.headersSent) res.end();
      else json(res, status, { error: message });
    });
  };
}
