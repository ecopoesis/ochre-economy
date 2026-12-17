// Photos: a rotating full-screen background. The server lists the photo folder and
// serves each photo resized for the screen; the browser half does the crossfade.
//
// Settings: directory (required), intervalSeconds (60, min 5), fadeSeconds (3),
//           order ("shuffle" | "name"), dim (0..1, 0).
// Data:     { photos: string[] } paths relative to the directory, sorted by name.
// Asset:    <relative path>?w=<px>&h=<px> -> JPEG that covers the w x h box, never upscaled.
//
// Output is baseline-sequential JPEG (mozjpeg, q82, 4:2:0): libjpeg-turbo decodes it
// fastest on a Pi, and it is cached on disk so the encode cost is paid once. WebP and
// AVIF are smaller but several times slower to decode on that hardware, and the
// decode happens once a minute on a 4K image.

import { createHash } from "node:crypto";
import { readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import sharp from "sharp";
import { asRecord, optNumber, optString, SettingsError } from "../types.ts";
import type { Asset, WidgetContext, WidgetProvider } from "../types.ts";

export interface PhotosSettings {
  directory: string;
  intervalSeconds: number;
  fadeSeconds: number;
  order: "shuffle" | "name";
  dim: number;
}

export interface PhotosData {
  photos: string[];
}

/** Bump when the encoding changes, so old cache entries stop matching. */
const CACHE_VERSION = "1";
const MAX_CACHE_BYTES = 1024 * 1024 * 1024;
const PRUNE_INTERVAL_MS = 60_000;
const MAX_CONCURRENT_RESIZES = 2;
const MAX_DEPTH = 16;
/** Requested sizes round up to a multiple of this and are clamped to the range below. */
const BUCKET = 256;
const MIN_SIDE = 256;
const MAX_SIDE = 4096;
const DEFAULT_SIDE = 1920;

const SKIPPED_DIRS = new Set(["@eadir", "#recycle", "@recycle", "$recycle.bin", "__macosx", "lost+found", ".@__thumb"]);

/** Extensions this sharp build can decode. Vector and libvips-native formats are not photos. */
const EXTENSIONS: ReadonlySet<string> = new Set(
  Object.entries(sharp.format)
    .filter(([id, f]) => f.input.file && id !== "svg" && id !== "vips")
    .flatMap(([, f]) => f.input.fileSuffix ?? [])
    .map((s) => s.toLowerCase()),
);

function isPhotoName(name: string): boolean {
  if (name.startsWith(".")) return false;
  return EXTENSIONS.has(extname(name).toLowerCase());
}

function isInside(root: string, target: string): boolean {
  return target.startsWith(root.endsWith(sep) ? root : root + sep);
}

async function listPhotos(root: string): Promise<string[]> {
  const out: string[] = [];
  const realRoot = await realpath(root);
  const visited = new Set<string>();

  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return;
    const real = await realpath(dir);
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = entry.name;
      if (name.startsWith(".") || SKIPPED_DIRS.has(name.toLowerCase())) continue;
      const full = join(dir, name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        // Followed only while the target stays inside the photo folder, matching what `asset` will serve.
        try {
          const target = await realpath(full);
          if (!isInside(realRoot, target)) continue;
          const info = await stat(target);
          isDir = info.isDirectory();
          isFile = info.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        // An unreadable subfolder costs its photos, not the whole listing.
        await walk(full, `${prefix}${name}/`, depth + 1).catch(() => {});
      }
      else if (isFile && isPhotoName(name)) out.push(`${prefix}${name}`);
    }
  }

  await walk(root, "", 0);
  return out.sort((a, b) => a.localeCompare(b, "en", { numeric: true }) || (a < b ? -1 : 1));
}

/** Resolve a request path to a real photo file inside `directory`, or null. Follows symlinks only to targets inside. */
async function resolvePhoto(directory: string, relative: string): Promise<string | null> {
  if (!relative || relative.includes("\0") || isAbsolute(relative)) return null;
  const segments = relative.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".." || s.startsWith(".") || SKIPPED_DIRS.has(s.toLowerCase()))) {
    return null;
  }
  if (!isPhotoName(segments[segments.length - 1]!)) return null;
  try {
    const root = await realpath(directory);
    const target = await realpath(resolve(root, relative));
    if (!isInside(root, target)) return null;
    if (!(await stat(target)).isFile()) return null;
    return target;
  } catch {
    return null;
  }
}

function clampSide(raw: string | null): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SIDE;
  return Math.min(MAX_SIDE, Math.max(MIN_SIDE, Math.ceil(n / BUCKET) * BUCKET));
}

/** Runs at most `max` tasks at once; the rest wait their turn in order. */
export function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((go) => waiting.push(go));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

const limit = createLimiter(MAX_CONCURRENT_RESIZES);
const inflight = new Map<string, Promise<Uint8Array>>();
const lastPrune = new Map<string, number>();

async function resize(file: string, boxW: number, boxH: number): Promise<Uint8Array> {
  const meta = await sharp(file, { failOn: "error" }).metadata();
  if (!meta.width || !meta.height) throw new Error("not a readable image");
  const turned = (meta.orientation ?? 1) >= 5;
  const srcW = turned ? meta.height : meta.width;
  const srcH = turned ? meta.width : meta.height;
  // Smallest scale that covers the box, never above 1 (no upscaling).
  const scale = Math.min(1, Math.max(boxW / srcW, boxH / srcH));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  return sharp(file, { failOn: "error" })
    .autoOrient()
    .resize(width, height, { fit: "fill" })
    .jpeg({ quality: 82, mozjpeg: true, progressive: false })
    .toBuffer();
}

/**
 * Keep the cache directory under `maxBytes` by deleting least recently used files
 * (hits refresh a file's mtime) down to 80% of the cap. Also sweeps abandoned temp files.
 */
export async function pruneCache(dir: string, maxBytes: number): Promise<void> {
  const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
  const now = Date.now();
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      if (name.endsWith(".tmp")) {
        if (now - info.mtimeMs > 600_000) await rm(path, { force: true });
      } else if (name.endsWith(".jpg")) {
        files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
      }
    } catch {
      // Removed by a concurrent prune; nothing to do.
    }
  }
  let total = files.reduce((sum, f) => sum + f.size, 0);
  if (total <= maxBytes) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const f of files) {
    if (total <= maxBytes * 0.8) break;
    await rm(f.path, { force: true });
    total -= f.size;
  }
}

function schedulePrune(dir: string, maxBytes: number, log: (m: string) => void): void {
  const now = Date.now();
  if (now - (lastPrune.get(dir) ?? 0) < PRUNE_INTERVAL_MS) return;
  lastPrune.set(dir, now);
  pruneCache(dir, maxBytes).catch((err: unknown) => log(`cache prune failed: ${err instanceof Error ? err.message : err}`));
}

async function cachedResize(file: string, mtimeMs: number, size: number, w: number, h: number, ctx: WidgetContext): Promise<Uint8Array> {
  const dir = ctx.cacheDir;
  const key = createHash("sha256").update(JSON.stringify([CACHE_VERSION, file, mtimeMs, size, w, h])).digest("hex");
  const path = join(dir, `${key}.jpg`);

  try {
    const hit = await readFile(path);
    // Refresh recency, but not on every view: this is the LRU signal for pruning.
    if (Date.now() - (await stat(path)).mtimeMs > 3_600_000) await utimes(path, new Date(), new Date());
    return hit;
  } catch {
    // Miss: fall through.
  }

  const pending = inflight.get(key);
  if (pending) return pending;
  const work = limit(async () => {
    const body = await resize(file, w, h);
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, body);
    await rename(tmp, path);
    schedulePrune(dir, MAX_CACHE_BYTES, ctx.log);
    return body;
  }).finally(() => inflight.delete(key));
  inflight.set(key, work);
  return work;
}

export const provider: WidgetProvider<PhotosSettings, PhotosData> = {
  type: "photos",
  ttlSeconds: 60,

  parseSettings(raw) {
    const rec = asRecord(raw);
    const directory = optString(rec, "directory", "");
    if (!directory) throw new SettingsError("directory is required");
    const intervalSeconds = optNumber(rec, "intervalSeconds", 60, { min: 5, max: 86_400 });
    const fadeSeconds = optNumber(rec, "fadeSeconds", 3, { min: 0, max: intervalSeconds });
    const order = optString(rec, "order", "shuffle");
    if (order !== "shuffle" && order !== "name") throw new SettingsError('order must be "shuffle" or "name"');
    const dim = optNumber(rec, "dim", 0, { min: 0, max: 1 });
    return { directory: resolve(directory), intervalSeconds, fadeSeconds, order, dim };
  },

  clientSettings({ intervalSeconds, fadeSeconds, order, dim }) {
    return { intervalSeconds, fadeSeconds, order, dim };
  },

  async load(settings) {
    try {
      return { photos: await listPhotos(settings.directory) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const why = code === "ENOENT" || code === "ENOTDIR" ? "does not exist" : code === "EACCES" ? "is not readable" : `could not be read (${code ?? err})`;
      throw new Error(`photo directory ${basename(settings.directory) || settings.directory} ${why}`);
    }
  },

  async asset(settings, ctx, path, query): Promise<Asset | null> {
    const file = await resolvePhoto(settings.directory, path);
    if (!file) return null;
    const info = await stat(file);
    const body = await cachedResize(file, info.mtimeMs, info.size, clampSide(query.get("w")), clampSide(query.get("h")), ctx);
    return { body, contentType: "image/jpeg", maxAgeSeconds: 86_400 };
  },
};
