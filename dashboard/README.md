# dashboard

The server and the page. Node 24 runs the TypeScript in `src/` directly; the browser half in
`web/` is plain ES modules. There is no build step.

```
npm install
cp .env.example .env
npm run dev          # http://localhost:8000, restarts on change, open pages reload themselves
npm run check        # type check + tests
```

## Layout

```
dashboards/<name>.yaml   one file per screen, served at /d/<name>
src/                     core: config, settings, cache, routing   (you rarely touch this)
src/widgets/<type>.ts    a widget's server half: fetch and shape data
web/core/                core: page bootstrap, widget base class, design tokens
web/widgets/<type>.js    a widget's browser half: a custom element that renders the data
web/manage/              the management page
test/
```

## A dashboard file

```yaml
title: Family
timezone: America/New_York     # day boundaries and the clock use this, not the device's zone
locale: en-US
scale: 1                       # optional: enlarge or shrink everything

grid:                          # a CSS grid
  columns: [1fr, auto]
  rows: [1fr, auto, auto]
  areas:
    - calendar calendar
    - .        alerts
    - clock    weather

widgets:
  - type: weather              # which widget
    id: weather                # optional; defaults to the type. Needed to use a type twice.
    area: weather              # a name from grid.areas, or `layer: background` to fill the screen
    panel: true                # draw the translucent panel behind it
    refreshSeconds: 600        # how often the browser asks for data
    settings: { ... }          # the widget's own options
```

`${NAME}` and `${NAME:-default}` are filled from the household settings saved on the
management page (`/manage`), which start out as the environment's values. Use them for
anything private. `LATITUDE`, `LONGITUDE`, `TIMEZONE`, `UNITS`, `ALERT_ZONES`, `CALENDAR_DAYS` and
`PHOTO_INTERVAL_SECONDS` are text; `CALENDARS` is the list of enabled calendars and is
written as a whole value (`calendars: ${CALENDARS}`). Saving the file, or saving on the
management page, reloads every page showing the dashboard.

## Widgets

| Type | Shows | Settings |
|---|---|---|
| `calendar` | Agenda for the next days, blended from several iCal feeds | `days` (1–14, default 4); `feeds`: addresses separated by spaces or commas; `calendars`: list of `{ url, name, color }` for feeds that need their own name or accent colour |
| `weather` | Current conditions and a daily forecast ([Open-Meteo](https://open-meteo.com)) | `latitude`, `longitude`; `units`: `imperial` or `metric`; `days` (1–7, default 5) |
| `alerts` | Red box while a US National Weather Service alert is active, one alert at a time: its name and the first lines of the text (what, where, when, impacts, advice), the rest scrolling into view. Takes no space otherwise | `latitude`, `longitude`; `zones`: extra NWS zone codes, such as nearby waters, since marine warnings never cover a point on land; `lines`: lines of text on show before scrolling (default 4); `maxHeight`: the tallest the box may be, in rem (default 20) |
| `photos` | Rotating full-screen photo with a crossfade | `directory`; `intervalSeconds` (default 60); `fadeSeconds` (default 3); `order`: `shuffle` or `name`; `dim`: 0–1 darkening for legibility |
| `clock` | Time and date | `hour12` (default true) |

## Writing a widget

A widget is two files that share a type name. Nothing else needs editing: providers and
elements are found by file name.

**`src/widgets/solar.ts`** fetches and shapes the data. It runs on the server, so secrets and
slow or flaky upstreams stay there. The core caches the result for `ttlSeconds`, shares one
upstream request between concurrent viewers, and keeps serving the last good result (marked
stale) when a refresh fails.

```ts
import { asRecord, optString, type WidgetProvider } from "../types.ts";

interface Settings { site: string; apiKey: string }
interface Data { producingWatts: number; batteryPercent: number }

export const provider: WidgetProvider<Settings, Data> = {
  type: "solar",
  ttlSeconds: 60,
  parseSettings(raw) {
    const r = asRecord(raw);
    return { site: optString(r, "site", ""), apiKey: optString(r, "apiKey", "") };
  },
  // What the browser may see. Omit it and the browser sees none of the settings.
  clientSettings: () => ({}),
  async load(settings, ctx) {
    const res = await ctx.fetch(`https://example.com/site/${settings.site}?key=${settings.apiKey}`);
    const body = (await res.json()) as { power: number; soc: number };
    return { producingWatts: body.power, batteryPercent: body.soc };
  },
};
```

**`web/widgets/solar.js`** renders it. Each widget lives in its own shadow root, so its CSS
cannot collide with another's.

```js
// @ts-check
import { html, OchreWidget } from "../core/widget.js";

export default class SolarWidget extends OchreWidget {
  static styles = `
    :host { padding: 1rem 1.4rem; }
    .watts { font-size: 3rem; }
    .battery { color: var(--text-dim); }
  `;

  /** @param {{ producingWatts: number, batteryPercent: number }} data */
  render(data) {
    this.setContent(html`
      <div class="watts">${data.producingWatts} W</div>
      <div class="battery">Battery ${data.batteryPercent}%</div>
    `);
  }
}
```

Then place it in a dashboard file:

```yaml
  - type: solar
    area: solar
    panel: true
    refreshSeconds: 60
    settings: { site: "${SOLAR_SITE}", apiKey: "${SOLAR_API_KEY}" }
```

Rules that keep the page healthy on a small computer that never restarts:

- Size everything in `rem` and colour everything with the tokens in `web/core/base.css`;
  1rem is a fixed fraction of the screen, so the page scales to any display.
- Interpolate text through the `html` tag. It escapes every value.
- Clear timers in `disconnected()`. Animate with `transform` and `opacity` only.
- A widget that only needs the browser (like `clock`) has no server file: override
  `connected()` instead of `render()`. Its settings go to the browser exactly as written,
  so never put a secret in them; a widget with a secret needs a provider.
- Binary sub-resources (images) go through the provider's `asset()` and `this.assetUrl()`;
  see `photos`.

## Endpoints

| | |
|---|---|
| `/d/<name>` | The page |
| `/api/dashboards/<name>` | Layout and browser-safe settings |
| `/api/dashboards/<name>/widgets/<id>/data` | `{ data, fetchedAt, stale, error? }` |
| `/api/dashboards/<name>/widgets/<id>/asset/<path>` | Binary sub-resources |
| `/api/version` | Changes when the code or any dashboard file changes; pages poll it and reload |
| `/manage` | The management page; `/api/manage/settings` (GET, PUT) and `/api/manage/check` (POST) behind it |
| `/healthz` | Liveness |
