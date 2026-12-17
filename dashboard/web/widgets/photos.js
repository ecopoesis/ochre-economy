// @ts-check
// Photos: full-screen background slideshow. Settings: intervalSeconds, fadeSeconds,
// order ("shuffle" | "name"), dim (0..1). Data: { photos: string[] }.
//
// Two <img> layers are the only images that exist. The next photo is loaded and
// decoded in the hidden layer, then that layer fades in over the visible one; once
// the fade ends the old layer's image is released.

import { html, OchreWidget } from "../core/widget.js";

const LOAD_TIMEOUT_MS = 45_000;
const MAX_SKIPS = 5;

/** @param {number} ms */
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** @param {string[]} list */
function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export default class PhotosWidget extends OchreWidget {
  static styles = `
    :host {
      background: linear-gradient(160deg, #1d2733 0%, #10151c 55%, #07090c 100%);
    }
    img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      opacity: 0;
      z-index: 0;
      will-change: opacity;
      transition: opacity var(--fade, 3s) ease-in-out;
    }
    img.front { opacity: 1; z-index: 2; }
    img.back { opacity: 1; z-index: 1; transition: none; }
    .scrim { position: absolute; inset: 0; z-index: 3; pointer-events: none; background: #000; opacity: var(--dim, 0); }
  `;

  /** @type {string[]} */
  #list = [];
  /** @type {string[]} photos still to show in this round */
  #queue = [];
  /** @type {string | undefined} */
  #current;
  /** @type {HTMLImageElement[]} */
  #layers = [];
  /** The layer currently on screen. */
  #front = 0;
  /** @type {number | undefined} */
  #timer;
  #busy = false;
  #running = false;

  connected() {
    const fade = Number(this.settings.fadeSeconds ?? 3);
    this.style.setProperty("--fade", `${fade}s`);
    this.style.setProperty("--dim", String(this.settings.dim ?? 0));
    this.setContent(html`<img alt="" decoding="async"><img alt="" decoding="async"><div class="scrim"></div>`);
    this.#layers = /** @type {HTMLImageElement[]} */ ([...this.root.querySelectorAll("img")]);
    this.#running = true;
  }

  disconnected() {
    this.#running = false;
    clearTimeout(this.#timer);
    for (const img of this.#layers) this.#release(img);
  }

  /** @param {{ photos: string[] }} data */
  render(data) {
    const photos = Array.isArray(data?.photos) ? data.photos : [];
    const same = photos.length === this.#list.length && photos.every((p, i) => p === this.#list[i]);
    if (same) return;
    this.#merge(photos);
    if (photos.length && !this.#busy && this.#timer === undefined) this.#schedule(0);
  }

  /**
   * Fold a changed list into the running sequence: photos already shown this round
   * stay shown, removed ones drop out, new ones are slotted in at random.
   * @param {string[]} photos
   */
  #merge(photos) {
    const known = new Set(this.#list);
    const now = new Set(photos);
    this.#list = photos;
    if (this.settings.order === "name") {
      this.#queue = this.#afterCurrent(photos);
      return;
    }
    this.#queue = this.#queue.filter((p) => now.has(p));
    for (const added of photos.filter((p) => !known.has(p) && p !== this.#current)) {
      this.#queue.splice(Math.floor(Math.random() * (this.#queue.length + 1)), 0, added);
    }
  }

  /** @param {string[]} photos */
  #afterCurrent(photos) {
    const at = this.#current === undefined ? -1 : photos.indexOf(this.#current);
    return photos.slice(at + 1);
  }

  /** @returns {string | undefined} */
  #take() {
    if (!this.#queue.length) {
      if (this.settings.order === "name") {
        this.#queue = [...this.#list];
      } else {
        this.#queue = shuffled(this.#list);
        // Never open a new round with the photo that just closed the last one.
        if (this.#queue.length > 1 && this.#queue[0] === this.#current) this.#queue.push(/** @type {string} */ (this.#queue.shift()));
      }
    }
    return this.#queue.shift();
  }

  /** @param {number} ms */
  #schedule(ms) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#advance(), ms);
  }

  async #advance() {
    this.#timer = undefined;
    if (!this.#running || this.#busy) return;
    this.#busy = true;
    try {
      for (let attempt = 0; attempt < MAX_SKIPS && this.#list.length; attempt++) {
        const photo = this.#take();
        if (photo === undefined) break;
        if (await this.#show(photo)) break;
      }
    } finally {
      this.#busy = false;
    }
    // Retry after a full interval even when everything failed: the share may be back by then.
    if (this.#running && this.#list.length) this.#schedule(Number(this.settings.intervalSeconds ?? 60) * 1000);
  }

  /**
   * Load and decode `photo` in the hidden layer, then fade it in.
   * @param {string} photo
   * @returns {Promise<boolean>} false when the photo could not be shown
   */
  async #show(photo) {
    const incoming = /** @type {HTMLImageElement} */ (this.#layers[1 - this.#front]);
    const outgoing = /** @type {HTMLImageElement} */ (this.#layers[this.#front]);
    const dpr = window.devicePixelRatio || 1;
    incoming.src = this.assetUrl(photo, {
      w: Math.round(window.innerWidth * dpr),
      h: Math.round(window.innerHeight * dpr),
    });
    try {
      await Promise.race([
        incoming.decode(),
        sleep(LOAD_TIMEOUT_MS).then(() => {
          throw new Error("timed out");
        }),
      ]);
    } catch (err) {
      console.warn(`photos: skipping ${photo}:`, err);
      this.#release(incoming);
      return false;
    }
    if (!this.#running) return false;

    this.#current = photo;
    this.#front = 1 - this.#front;
    outgoing.className = "back";
    incoming.className = "front";
    const fadeMs = Number(this.settings.fadeSeconds ?? 3) * 1000;
    // The interval is never shorter than the fade, so this runs before the next photo loads.
    setTimeout(() => {
      if (this.#layers[this.#front] !== outgoing) this.#release(outgoing);
    }, fadeMs + 100);
    return true;
  }

  /** Drop an image's pixels and hide its layer. @param {HTMLImageElement} img */
  #release(img) {
    img.className = "";
    img.removeAttribute("src");
  }
}
