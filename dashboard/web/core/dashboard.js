// @ts-check
// Page bootstrap: read the dashboard description, lay out the grid, mount one
// custom element per widget, and reload when the server reports a new version.

import { OchreWidget } from "./widget.js";

const VERSION_POLL_SECONDS = 30;
const RETRY_SECONDS = 10;

const grid = /** @type {HTMLElement} */ (document.getElementById("grid"));
const background = /** @type {HTMLElement} */ (document.getElementById("background"));
const status = /** @type {HTMLElement} */ (document.getElementById("status"));
const name = location.pathname.split("/")[2] ?? "";

/** @param {string} message empty to clear */
function setStatus(message) {
  status.textContent = message;
  status.hidden = message === "";
}

/** @param {string} url */
async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `${url} answered ${response.status}`);
  return body;
}

/**
 * Load a widget type's module and register its element. A broken or missing
 * module costs that one widget, never the page.
 * @param {string} type
 * @returns {Promise<string | null>} the element's tag name
 */
async function defineWidget(type) {
  const tag = `ochre-${type}`;
  if (customElements.get(tag)) return tag;
  try {
    const mod = await import(`/static/widgets/${type}.js`);
    if (!(mod.default?.prototype instanceof OchreWidget)) throw new Error("module has no default OchreWidget export");
    if (!customElements.get(tag)) customElements.define(tag, mod.default);
    return tag;
  } catch (err) {
    console.error(`widget type ${type}:`, err);
    return null;
  }
}

/** @param {any} dash */
async function mount(dash) {
  document.title = dash.title;
  document.documentElement.lang = dash.locale;
  document.documentElement.style.setProperty("--scale", String(dash.scale));
  grid.style.gridTemplateColumns = dash.grid.columns.join(" ");
  grid.style.gridTemplateRows = dash.grid.rows.join(" ");
  grid.style.gridTemplateAreas = dash.grid.areas.map((/** @type {string} */ row) => `"${row}"`).join(" ");

  const info = { name: dash.name, timezone: dash.timezone, locale: dash.locale };
  const tags = await Promise.all(dash.widgets.map((/** @type {any} */ w) => defineWidget(w.type)));
  dash.widgets.forEach((/** @type {any} */ w, /** @type {number} */ i) => {
    const tag = tags[i];
    if (!tag) return;
    const el = /** @type {OchreWidget} */ (document.createElement(tag));
    el.dashboard = info;
    el.config = w;
    el.id = `widget-${w.id}`;
    if (w.panel) el.classList.add("panel");
    if (w.layer === "background") {
      background.append(el);
    } else {
      el.style.gridArea = w.area;
      grid.append(el);
    }
  });
}

/**
 * Reload when the server's version changes (new deploy or edited dashboard file),
 * but only once the new version can actually serve this dashboard, so a bad
 * deploy leaves the old page on the wall instead of an error.
 * @param {string} loaded
 */
function watchVersion(loaded) {
  setInterval(async () => {
    try {
      const { version } = await getJson("/api/version");
      if (version === loaded) return;
      await getJson(`/api/dashboards/${name}`);
      await canServePage();
      location.reload();
    } catch {
      // Server unreachable or dashboard broken: keep what is on screen.
    }
  }, VERSION_POLL_SECONDS * 1000);
}

/** Throws unless the server can deliver the page itself, so a reload never lands on an error page. */
async function canServePage() {
  for (const url of [location.pathname, "/static/core/dashboard.js", "/static/core/widget.js"]) {
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  }
}

async function start() {
  // Tells the watchdog in index.html that this module loaded and is in charge of recovery.
  /** @type {any} */ (window).ochreBooted = true;
  for (;;) {
    try {
      const dash = await getJson(`/api/dashboards/${name}`);
      setStatus("");
      await mount(dash);
      watchVersion(dash.version);
      return;
    } catch (err) {
      setStatus(`${err instanceof Error ? err.message : err}. Retrying…`);
      await new Promise((r) => setTimeout(r, RETRY_SECONDS * 1000));
    }
  }
}

void start();
