import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { asRecord, optNumber, optString, SettingsError } from "./types.ts";

export interface WidgetConfig {
  id: string;
  type: string;
  /** Grid area name, or undefined when the widget sits on a full-bleed layer. */
  area?: string;
  /** "background" puts the widget behind the grid, filling the screen. */
  layer?: "background";
  /** Draw the translucent panel behind the widget. */
  panel: boolean;
  /** How often the browser asks for fresh data. */
  refreshSeconds: number;
  settings: unknown;
}

export interface GridConfig {
  columns: string[];
  rows: string[];
  areas: string[];
}

export interface Dashboard {
  name: string;
  title: string;
  timezone: string;
  locale: string;
  /** Multiplier on the base type size, for a display viewed from further away or closer. */
  scale: number;
  grid: GridConfig;
  widgets: WidgetConfig[];
}

export interface LoadedDashboards {
  dashboards: Map<string, Dashboard>;
  /** Dashboards whose file failed to parse, by name, with the reason. */
  errors: Map<string, string>;
  /** Changes whenever any dashboard file changes. */
  hash: string;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;
// Track sizes and area rows are written into a stylesheet, so keep them to CSS grid vocabulary.
const TRACK = /^[\w\s.%(),-]+$/;
const AREA_ROW = /^[\w\s.-]+$/;

/**
 * Replace ${VAR} and ${VAR:-default} in every string of a parsed YAML tree.
 * Runs after parsing so a variable's value can never change the document's structure.
 * An unset variable with no default becomes "" and is reported through `missing`.
 * A variable may hold a list (the calendars): a value that is exactly ${NAME} becomes
 * that list; inside a longer string only text variables are substituted.
 */
export function interpolate(value: unknown, env: Record<string, unknown>, missing: Set<string>): unknown {
  if (typeof value === "string") {
    const whole = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (whole && typeof env[whole[1]!] === "object" && env[whole[1]!] !== null) return structuredClone(env[whole[1]!]);
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => {
      const v = env[name];
      if (typeof v === "string" && v !== "") return v;
      if (fallback !== undefined) return fallback;
      missing.add(name);
      return "";
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, env, missing));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, env, missing)]));
  }
  return value;
}

function stringList(raw: unknown, key: string, pattern: RegExp): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new SettingsError(`grid.${key} must be a non-empty list`);
  return raw.map((item) => {
    const s = typeof item === "number" ? String(item) : item;
    if (typeof s !== "string" || !pattern.test(s)) throw new SettingsError(`grid.${key}: invalid value ${JSON.stringify(item)}`);
    return s.trim().replace(/\s+/g, " ");
  });
}

export function parseDashboard(name: string, raw: unknown): Dashboard {
  const doc = asRecord(raw, "dashboard file");
  const gridRaw = asRecord(doc.grid, "grid");
  const grid: GridConfig = {
    columns: stringList(gridRaw.columns, "columns", TRACK),
    rows: stringList(gridRaw.rows, "rows", TRACK),
    areas: stringList(gridRaw.areas, "areas", AREA_ROW),
  };
  const areaNames = new Set(grid.areas.flatMap((row) => row.split(" ")).filter((a) => a !== "."));

  if (!Array.isArray(doc.widgets)) throw new SettingsError("widgets must be a list");
  const seen = new Set<string>();
  const widgets = doc.widgets.map((entry, i): WidgetConfig => {
    const w = asRecord(entry, `widgets[${i}]`);
    const type = optString(w, "type", "");
    if (!NAME.test(type)) throw new SettingsError(`widgets[${i}].type is required (lowercase letters, digits, dashes)`);
    const id = optString(w, "id", type);
    if (!NAME.test(id)) throw new SettingsError(`widgets[${i}].id: invalid value ${JSON.stringify(id)}`);
    if (seen.has(id)) throw new SettingsError(`widget id "${id}" is used twice; give one of them an explicit id`);
    seen.add(id);

    const layer = optString(w, "layer", "");
    const area = optString(w, "area", "");
    if (layer && layer !== "background") throw new SettingsError(`widget "${id}": layer must be "background"`);
    if (!layer && !area) throw new SettingsError(`widget "${id}": set either area or layer`);
    if (area && !areaNames.has(area)) throw new SettingsError(`widget "${id}": area "${area}" is not in grid.areas`);

    return {
      id,
      type,
      area: layer ? undefined : area,
      layer: layer ? "background" : undefined,
      panel: w.panel === true,
      refreshSeconds: optNumber(w, "refreshSeconds", 300, { min: 5, max: 86_400 }),
      settings: w.settings ?? {},
    };
  });

  const timezone = optString(doc, "timezone", "UTC");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new SettingsError(`timezone "${timezone}" is not a known IANA zone`);
  }

  let locale = optString(doc, "locale", "en-US");
  try {
    locale = Intl.getCanonicalLocales(locale)[0] ?? "en-US";
  } catch {
    throw new SettingsError(`locale "${locale}" is not a valid language tag (write en-US, not en_US)`);
  }

  return {
    name,
    title: optString(doc, "title", name),
    timezone,
    locale,
    scale: optNumber(doc, "scale", 1, { min: 0.25, max: 4 }),
    grid,
    widgets,
  };
}

/** Reads every *.yaml in a directory; re-parses only when a file's mtime or size changes. */
export class DashboardStore {
  #dir: string;
  #variables: () => Record<string, unknown>;
  #variablesStamp: () => string;
  #stamp = "";
  #loaded: LoadedDashboards = { dashboards: new Map(), errors: new Map(), hash: "" };
  #log: (message: string) => void;

  /**
   * `variables` supplies the values for ${NAME}; pass a function (with a stamp that changes
   * when its answer does) when they can change while the server runs.
   */
  constructor(
    dir: string,
    variables: Record<string, unknown> | { get: () => Record<string, unknown>; stamp: () => string },
    log: (message: string) => void = () => {},
  ) {
    this.#dir = dir;
    if (typeof variables.get === "function" && typeof variables.stamp === "function") {
      this.#variables = variables.get as () => Record<string, unknown>;
      this.#variablesStamp = variables.stamp as () => string;
    } else {
      this.#variables = () => variables as Record<string, unknown>;
      this.#variablesStamp = () => "";
    }
    this.#log = log;
  }

  load(): LoadedDashboards {
    const files = readdirSync(this.#dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .sort();
    const stamp = files
      .map((f) => {
        const st = statSync(join(this.#dir, f));
        return `${f}:${st.mtimeMs}:${st.size}`;
      })
      .concat(this.#variablesStamp())
      .join("|");
    if (stamp === this.#stamp) return this.#loaded;
    const env = this.#variables();

    const dashboards = new Map<string, Dashboard>();
    const errors = new Map<string, string>();
    const hash = createHash("sha256");
    for (const file of files) {
      const name = basename(file).replace(/\.ya?ml$/, "");
      const text = readFileSync(join(this.#dir, file), "utf8");
      hash.update(file).update(text);
      try {
        if (!NAME.test(name)) throw new SettingsError("file name must be lowercase letters, digits and dashes");
        const missing = new Set<string>();
        const doc = interpolate(parseYaml(text), env, missing);
        // Hash what the dashboard resolves to, so changing a variable also reloads open pages.
        hash.update(JSON.stringify(doc) ?? "");
        if (missing.size > 0) this.#log(`dashboard ${name}: unset variables: ${[...missing].sort().join(", ")}`);
        dashboards.set(name, parseDashboard(name, doc));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.set(name, message);
        this.#log(`dashboard ${name}: ${message}`);
      }
    }
    this.#stamp = stamp;
    this.#loaded = { dashboards, errors, hash: hash.digest("hex").slice(0, 12) };
    return this.#loaded;
  }
}
