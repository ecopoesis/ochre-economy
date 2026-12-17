// @ts-check
// The browser half of the widget contract. A widget module default-exports a
// subclass of OchreWidget; the core registers it as <ochre-TYPE> and feeds it data.

/**
 * @typedef {object} DashboardInfo
 * @property {string} name
 * @property {string} timezone IANA zone the dashboard runs in (not the browser's)
 * @property {string} locale
 *
 * @typedef {object} WidgetInfo
 * @property {string} id
 * @property {string} type
 * @property {number} refreshSeconds
 * @property {boolean} hasData whether the server has a data endpoint for this widget
 * @property {Record<string, any>} settings the browser-safe part of the widget's settings
 * @property {string} [error] configuration error to show instead of the widget
 *
 * @typedef {object} Envelope
 * @property {any} data
 * @property {string} fetchedAt
 * @property {boolean} stale
 * @property {string} [error]
 */

class SafeHtml {
  /** @param {string} value */
  constructor(value) {
    this.value = value;
  }
  toString() {
    return this.value;
  }
}

/** @param {unknown} v */
function escape(v) {
  return String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** @param {unknown} v @returns {string} */
function interpolate(v) {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof SafeHtml) return v.value;
  if (Array.isArray(v)) return v.map(interpolate).join("");
  return escape(v);
}

/**
 * Tagged template that escapes every interpolated value. Nest html`` results and
 * arrays of them freely; null, undefined and false render as nothing.
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 */
export function html(strings, ...values) {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) out += interpolate(values[i]) + (strings[i + 1] ?? "");
  return new SafeHtml(out);
}

/**
 * Today's date in a zone as YYYY-MM-DD.
 * @param {string} timeZone
 * @param {Date} [now]
 */
export function dateInZone(timeZone, now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const baseSheet = new CSSStyleSheet();
baseSheet.replaceSync(`
  :host { display: block; box-sizing: border-box; overflow: hidden; }
  *, *::before, *::after { box-sizing: border-box; }
  :host([stale]) { position: relative; }
  :host([stale])::after {
    content: "not updating"; position: absolute; top: 0.35rem; right: 0.6rem;
    font-size: 0.7rem; letter-spacing: 0.04em; color: var(--text-faint);
  }
  .widget-error { padding: 0.5rem 0.8rem; font-size: 0.9rem; color: var(--text-dim); background: rgb(0 0 0 / 0.5); }
`);

/** @type {WeakMap<Function, CSSStyleSheet>} */
const sheets = new WeakMap();

export class OchreWidget extends HTMLElement {
  /** CSS for this widget's shadow root. Use the tokens from base.css and rem units. */
  static styles = "";

  /** @type {DashboardInfo} */
  dashboard = { name: "", timezone: "UTC", locale: "en-US" };
  /** @type {WidgetInfo} */
  config = { id: "", type: "", refreshSeconds: 300, hasData: false, settings: {} };
  /** Last data successfully received, or null before the first load. @type {any} */
  data = null;

  /** @type {number | undefined} */
  #timer;
  #failures = 0;
  #refreshing = false;
  #root;

  constructor() {
    super();
    this.#root = this.attachShadow({ mode: "open" });
    const ctor = /** @type {typeof OchreWidget} */ (this.constructor);
    let sheet = sheets.get(ctor);
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(ctor.styles);
      sheets.set(ctor, sheet);
    }
    this.#root.adoptedStyleSheets = [baseSheet, sheet];
  }

  /** Browser-safe settings from the dashboard file. */
  get settings() {
    return this.config.settings;
  }

  connectedCallback() {
    if (this.config.error) {
      this.setContent(html`<div class="widget-error">${this.config.type}: ${this.config.error}</div>`);
      return;
    }
    this.connected();
    if (this.config.hasData) void this.refresh();
  }

  disconnectedCallback() {
    clearTimeout(this.#timer);
    this.disconnected();
  }

  /** Fetch data now and schedule the next fetch. Safe to call at any time. */
  async refresh() {
    // Overlapping calls (the regular timer and a widget's own midnight refresh) must not
    // each leave a timer behind: only one runs, and it owns the next schedule.
    if (this.#refreshing) return;
    this.#refreshing = true;
    clearTimeout(this.#timer);
    let delay = this.config.refreshSeconds;
    try {
      const response = await fetch(`/api/dashboards/${this.dashboard.name}/widgets/${this.config.id}/data`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`data request answered ${response.status}`);
      /** @type {Envelope} */
      const envelope = await response.json();
      this.#failures = 0;
      this.data = envelope.data;
      this.toggleAttribute("stale", envelope.stale);
      this.render(envelope.data, envelope);
    } catch (err) {
      // Keep showing what we have; a wall display should never blank on a network blip.
      this.#failures += 1;
      delay = Math.min(delay, 30);
      if (this.#failures >= 3) this.toggleAttribute("stale", true);
      console.warn(`${this.config.id}:`, err);
    }
    this.#refreshing = false;
    clearTimeout(this.#timer);
    if (this.isConnected) this.#timer = setTimeout(() => void this.refresh(), delay * 1000);
  }

  /**
   * Replace the widget's content.
   * @param {SafeHtml} content an html`` result
   */
  setContent(content) {
    this.#root.innerHTML = content.value;
  }

  /** The widget's shadow root, for querying or updating elements in place. */
  get root() {
    return this.#root;
  }

  /**
   * URL of a binary sub-resource served by this widget's provider.
   * @param {string} path
   * @param {Record<string, string | number>} [query]
   */
  assetUrl(path, query = {}) {
    const params = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const qs = params.size ? `?${params}` : "";
    return `/api/dashboards/${this.dashboard.name}/widgets/${this.config.id}/asset/${encoded}${qs}`;
  }

  /** Called once when the element is attached. Set up timers and static content here. */
  connected() {}

  /** Called when the element is removed. Clear anything `connected` started. */
  disconnected() {}

  /**
   * Called with fresh data after every successful fetch.
   * @param {any} _data
   * @param {Envelope} _envelope
   */
  render(_data, _envelope) {}
}
