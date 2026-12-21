// @ts-check
// The management page: edit household settings and save them to the server.
// Calendar addresses are write-only here. The server returns only a hint of each
// saved address, and a calendar keeps its address by id unless a new one is typed.

/**
 * @typedef {object} Calendar
 * @property {string} [id] present once saved
 * @property {string} name
 * @property {string} color
 * @property {boolean} enabled
 * @property {string} [urlHint] what the server shows of a saved address
 * @property {string} [url] only for a calendar added in this session
 * @property {string} [feedName] the feed's own name, learned from a check
 * @property {() => Promise<void>} [check] fetch the feed and show the result on its row
 */

const DEFAULT_COLOR = "#8a8a8a";

/** @param {string} id */
const el = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const form = /** @type {HTMLFormElement} */ (el("form"));
const list = el("calendars");
const newUrl = /** @type {HTMLInputElement} */ (el("new-url"));
const addButton = /** @type {HTMLButtonElement} */ (el("add"));
const saveButton = /** @type {HTMLButtonElement} */ (el("save"));

/** @type {Calendar[]} */
let calendars = [];
let dirty = false;

/**
 * @param {HTMLElement} target
 * @param {string} text
 * @param {"" | "good" | "bad"} [tone]
 */
function say(target, text, tone = "") {
  target.textContent = text;
  target.classList.toggle("good", tone === "good");
  target.classList.toggle("bad", tone === "bad");
}

/**
 * @param {string} path
 * @param {string} [method]
 * @param {unknown} [body]
 */
async function api(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `The server answered ${response.status}`);
  return data;
}

/** @param {{ ok: boolean, name?: string, events?: number, problem?: string }} result */
function describeCheck(result) {
  if (!result.ok) return result.problem ?? "That calendar could not be read";
  const count = result.events === 1 ? "1 event" : `${result.events ?? 0} events`;
  return result.name ? `Working: “${result.name}”, ${count}` : `Working: ${count}`;
}

function markDirty() {
  dirty = true;
  say(el("save-status"), "Unsaved changes");
}

function renderCalendars() {
  list.replaceChildren(
    ...calendars.map((cal, index) => {
      const item = document.createElement("li");
      item.classList.toggle("off", !cal.enabled);

      const on = document.createElement("input");
      on.type = "checkbox";
      on.className = "on";
      on.checked = cal.enabled;
      on.setAttribute("aria-label", "Show this calendar");
      on.addEventListener("change", () => {
        cal.enabled = on.checked;
        item.classList.toggle("off", !cal.enabled);
        markDirty();
      });

      const color = document.createElement("input");
      color.type = "color";
      color.className = "color";
      color.value = cal.color || DEFAULT_COLOR;
      color.setAttribute("aria-label", "Accent colour");
      color.addEventListener("input", () => {
        cal.color = color.value;
        markDirty();
      });

      const name = document.createElement("input");
      name.className = "name";
      name.value = cal.name;
      name.maxLength = 60;
      name.placeholder = cal.feedName ?? "Name (optional: the calendar's own name is used)";
      name.setAttribute("aria-label", "Calendar name");
      name.addEventListener("input", () => {
        cal.name = name.value;
        markDirty();
      });

      const where = document.createElement("span");
      where.className = "where";
      where.textContent = cal.id ? (cal.urlHint ?? "") : "New: not saved yet";

      const note = document.createElement("p");
      note.className = "status note";
      note.setAttribute("role", "status");

      const check = document.createElement("button");
      check.type = "button";
      check.className = "check";
      check.textContent = "Check";
      cal.check = async () => {
        check.disabled = true;
        say(note, "Checking…");
        try {
          const result = await api("/api/manage/check", "POST", cal.url ? { url: cal.url } : { id: cal.id });
          say(note, describeCheck(result), result.ok ? "good" : "bad");
          if (result.ok && result.name) {
            cal.feedName = result.name;
            name.placeholder = result.name;
          }
        } catch (err) {
          say(note, err instanceof Error ? err.message : String(err), "bad");
        }
        check.disabled = false;
      };
      check.addEventListener("click", () => void cal.check?.());

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${cal.name || cal.feedName || "this calendar"}`);
      remove.addEventListener("click", () => {
        calendars.splice(index, 1);
        renderCalendars();
        markDirty();
      });

      item.append(on, color, name, check, remove, where, note);
      return item;
    }),
  );
}

async function addCalendar() {
  const url = newUrl.value.trim();
  const status = el("add-status");
  if (!url) {
    say(status, "Paste the calendar's iCal address first", "bad");
    newUrl.focus();
    return;
  }
  addButton.disabled = true;
  say(status, "Checking…");
  try {
    const result = await api("/api/manage/check", "POST", { url });
    if (!result.ok) {
      // Not added: a calendar that cannot be read would only show as an error on the wall.
      say(status, describeCheck(result), "bad");
    } else {
      calendars.push({ name: "", color: "", enabled: true, url, feedName: result.name });
      newUrl.value = "";
      renderCalendars();
      markDirty();
      say(status, `${describeCheck(result)}. Save to put it on the dashboard.`, "good");
    }
  } catch (err) {
    say(status, err instanceof Error ? err.message : String(err), "bad");
  }
  addButton.disabled = false;
}

/** @param {any} settings the server's view of the settings */
function show(settings) {
  for (const key of ["latitude", "longitude", "timezone", "units", "alertZones", "calendarDays", "photoIntervalSeconds"]) {
    /** @type {HTMLInputElement} */ (form.elements.namedItem(key)).value = String(settings[key] ?? "");
  }
  calendars = settings.calendars.map((/** @type {Calendar} */ c) => ({ ...c }));
  renderCalendars();
  // Saved addresses are hidden, so an unnamed calendar is only recognisable by the name
  // its feed reports: look each one up, which also shows at a glance that it still works.
  for (const cal of calendars) void cal.check?.();
}

async function save() {
  const status = el("save-status");
  /** @param {string} key */
  const value = (key) => /** @type {HTMLInputElement} */ (form.elements.namedItem(key)).value.trim();
  saveButton.disabled = true;
  say(status, "Saving…");
  try {
    const saved = await api("/api/manage/settings", "PUT", {
      latitude: value("latitude"),
      longitude: value("longitude"),
      timezone: value("timezone"),
      units: value("units"),
      alertZones: value("alertZones"),
      calendarDays: value("calendarDays"),
      photoIntervalSeconds: value("photoIntervalSeconds"),
      calendars: calendars.map((c) => ({ id: c.id, url: c.url, name: c.name, color: c.color, enabled: c.enabled })),
    });
    show(saved);
    dirty = false;
    say(status, "Saved. Screens update within a minute.", "good");
  } catch (err) {
    say(status, err instanceof Error ? err.message : String(err), "bad");
  }
  saveButton.disabled = false;
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void save();
});
form.addEventListener("input", (event) => {
  if (event.target !== newUrl) markDirty();
});
addButton.addEventListener("click", () => void addCalendar());
newUrl.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  void addCalendar();
});
window.addEventListener("beforeunload", (event) => {
  if (dirty) event.preventDefault();
});

const zones = el("zones");
for (const zone of Intl.supportedValuesOf("timeZone")) {
  const option = document.createElement("option");
  option.value = zone;
  zones.append(option);
}

try {
  show(await api("/api/manage/settings"));
  form.hidden = false;
  el("loading").hidden = true;
} catch (err) {
  say(el("loading"), `Could not load the settings: ${err instanceof Error ? err.message : err}`, "bad");
}

export {};
