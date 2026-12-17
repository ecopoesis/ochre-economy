// @ts-check
// Weather icons: one consistent set of white line icons, drawn here as inline SVG
// on a 24x24 grid. They take their colour from the text colour (currentColor), so
// no image files, icon fonts or external requests are involved.

import { html } from "../core/widget.js";

/**
 * Rays around a point, as line elements.
 * @param {number} cx
 * @param {number} cy
 * @param {number} inner
 * @param {number} outer
 * @param {number[]} degrees angles in screen space: 0 is right, 90 is down
 */
function rays(cx, cy, inner, outer, degrees) {
  const f = (/** @type {number} */ n) => Math.round(n * 100) / 100;
  return degrees.map((deg) => {
    const a = (deg * Math.PI) / 180;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    return html`<line x1="${f(cx + c * inner)}" y1="${f(cy + s * inner)}" x2="${f(cx + c * outer)}" y2="${f(cy + s * outer)}" />`;
  });
}

const ALL_DIRECTIONS = [0, 45, 90, 135, 180, 225, 270, 315];

const CLOUD_PATH = "M7.5 15a3.5 3.5 0 0 1-.4-6.98A5 5 0 0 1 16.7 8.3 3.4 3.4 0 0 1 16.5 15z";

const cloud = html`<path d="${CLOUD_PATH}" />`;
const lowCloud = html`<g transform="translate(0 3.5)">${cloud}</g>`;
const cornerCloud = html`<g transform="translate(2 5)">${cloud}</g>`;

const sun = html`<circle cx="12" cy="12" r="4.2" />${rays(12, 12, 6.8, 9.2, ALL_DIRECTIONS)}`;
const moon = html`<path d="M20.5 13.8A8.5 8.5 0 1 1 10.2 3.5a6.8 6.8 0 0 0 10.3 10.3z" />`;
const cornerSun = html`<circle cx="8" cy="8" r="2.8" />${rays(8, 8, 4.8, 6.4, [135, 180, 225, 270, 315])}`;
const cornerMoon = html`<path d="M11.25 6.73A4.95 4.95 0 1 1 5.87 1.35a3.85 3.85 0 0 0 5.38 5.38z" />`;

/** Short precipitation strokes below a cloud whose base is at y=15. */
const rainDrops = html`<path d="M8 17.5l-1 3M12 17.5l-1 3M16 17.5l-1 3" />`;
const drizzleDrops = html`<path d="M8 17.5l-.5 1.5M12 17.5l-.5 1.5M16 17.5l-.5 1.5M10 20.5l-.5 1.5M14 20.5l-.5 1.5" />`;
/** @param {number} x @param {number} y */
const flake = (x, y) => html`<path d="M${x - 1.3} ${y}h2.6M${x} ${y - 1.3}v2.6" />`;
const snowFlakes = html`${flake(8, 19)}${flake(12, 21)}${flake(16, 19)}`;
const sleetDrops = html`<path d="M8 17.5l-1 3M16 17.5l-1 3" />${flake(12, 20)}`;
const bolt = html`<path d="M13 15.8l-3 3.8h4l-3 3.4" />`;

/** @type {Record<string, ReturnType<typeof html>>} */
const DAY = {
  clear: sun,
  "partly-cloudy": html`${cornerSun}${cornerCloud}`,
  cloudy: lowCloud,
  fog: html`<path d="M4 7.5h16M2.5 11.5h19M4 15.5h16M7 19.5h10" />`,
  drizzle: html`${cloud}${drizzleDrops}`,
  rain: html`${cloud}${rainDrops}`,
  sleet: html`${cloud}${sleetDrops}`,
  snow: html`${cloud}${snowFlakes}`,
  thunderstorm: html`${cloud}${bolt}`,
};

/** Only these differ after dark. */
/** @type {Record<string, ReturnType<typeof html>>} */
const NIGHT = {
  clear: moon,
  "partly-cloudy": html`${cornerMoon}${cornerCloud}`,
};

/**
 * @param {ReturnType<typeof html>} body
 */
function svg(body) {
  return html`<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/**
 * The icon for a condition from the server's vocabulary (see src/widgets/weather.ts).
 * An unrecognised condition gets a plain cloud rather than nothing.
 * @param {string} condition
 * @param {boolean} [isDay]
 */
export function weatherIcon(condition, isDay = true) {
  const body = (!isDay && NIGHT[condition]) || DAY[condition] || lowCloud;
  return svg(body);
}

/** A small "wind" glyph: three streamers with curled ends. */
export function windIcon() {
  return svg(html`<path d="M3 8h10a2.5 2.5 0 1 0-2.5-2.5M3 12h15a2.5 2.5 0 1 1-2.5 2.5M3 16h6.5a2 2 0 1 1-2 2" />`);
}
