import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import sharp from "sharp";
import { createLimiter, provider, pruneCache } from "../src/widgets/photos.ts";
import type { PhotosSettings } from "../src/widgets/photos.ts";
import type { WidgetContext } from "../src/types.ts";

let base: string;
let photos: string;
let outside: string;
let cacheDir: string;
let settings: PhotosSettings;
let ctx: WidgetContext;

function jpeg(width: number, height: number, background = "#c33"): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
}

async function put(relative: string, content: Buffer | string): Promise<void> {
  const full = join(photos, relative);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content);
}

async function serve(path: string, w: number, h: number) {
  return provider.asset!(settings, ctx, path, new URLSearchParams({ w: String(w), h: String(h) }));
}

async function dims(body: Uint8Array): Promise<{ width: number; height: number; format?: string }> {
  const m = await sharp(body).metadata();
  return { width: m.width, height: m.height, format: m.format };
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "photos-test-"));
  photos = join(base, "photos");
  outside = join(base, "outside");
  cacheDir = join(base, "cache");
  await mkdir(photos);
  await mkdir(outside);
  await mkdir(cacheDir);
  settings = provider.parseSettings({ directory: photos });
  ctx = {
    dashboard: { name: "t", timezone: "UTC", locale: "en-US" },
    widgetId: "photos",
    cacheDir,
    fetch: () => Promise.reject(new Error("no network in tests")),
    log: () => {},
  };

  await put("b.jpg", await jpeg(1000, 500));
  await put("a.png", await sharp({ create: { width: 40, height: 40, channels: 3, background: "#33c" } }).png().toBuffer());
  await put("sub/deep/c.webp", await sharp({ create: { width: 40, height: 40, channels: 3, background: "#3c3" } }).webp().toBuffer());
  await put("avif.avif", await sharp({ create: { width: 64, height: 64, channels: 3, background: "#cc3" } }).avif().toBuffer());
  await put("10.jpg", await jpeg(10, 10));
  await put("2.jpg", await jpeg(10, 10));
  // Things that must not be listed.
  await put(".hidden.jpg", await jpeg(10, 10));
  await put("._b.jpg", "appledouble");
  await put("@eaDir/b.jpg/SYNOPHOTO_THUMB_XL.jpg", await jpeg(10, 10));
  await put(".stfolder/x.jpg", await jpeg(10, 10));
  await put("notes.txt", "hello");
  await put("photo.heic", "not decodable here");
  await put("drawing.svg", "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'/>");
  // Symlinks: one inside, one escaping.
  await writeFile(join(outside, "secret.jpg"), await jpeg(30, 30));
  await symlink(join(outside, "secret.jpg"), join(photos, "escape.jpg"));
  await symlink(outside, join(photos, "escapedir"));
  await symlink(join(photos, "b.jpg"), join(photos, "alias.jpg"));
  await symlink(photos, join(photos, "sub", "loop"));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("settings", () => {
  test("defaults and client exposure", () => {
    const s = provider.parseSettings({ directory: "/x" });
    assert.deepEqual(provider.clientSettings!(s), { intervalSeconds: 60, fadeSeconds: 3, order: "shuffle", dim: 0 });
  });

  test("rejects bad values with readable messages", () => {
    assert.throws(() => provider.parseSettings({}), /directory is required/);
    assert.throws(() => provider.parseSettings({ directory: "/x", intervalSeconds: 2 }), /at least 5/);
    assert.throws(() => provider.parseSettings({ directory: "/x", order: "random" }), /order must be/);
    assert.throws(() => provider.parseSettings({ directory: "/x", dim: 1.5 }), /at most 1/);
    assert.throws(() => provider.parseSettings({ directory: "/x", intervalSeconds: 10, fadeSeconds: 20 }), /at most 10/);
  });
});

describe("load", () => {
  test("lists decodable photos recursively, naturally sorted, without debris", async () => {
    const { photos: listed } = await provider.load!(settings, ctx);
    assert.deepEqual(listed, ["2.jpg", "10.jpg", "a.png", "alias.jpg", "avif.avif", "b.jpg", "sub/deep/c.webp"]);
  });

  test("missing directory is a readable error", async () => {
    const missing = provider.parseSettings({ directory: join(base, "nope") });
    await assert.rejects(provider.load!(missing, ctx), /photo directory nope does not exist/);
  });

  test("an empty directory is valid", async () => {
    const empty = join(base, "empty");
    await mkdir(empty);
    assert.deepEqual(await provider.load!(provider.parseSettings({ directory: empty }), ctx), { photos: [] });
  });
});

describe("asset guards", () => {
  test("serves a normal photo", async () => {
    const asset = await serve("b.jpg", 2000, 2000);
    assert.ok(asset);
    assert.equal(asset.contentType, "image/jpeg");
    assert.equal(asset.maxAgeSeconds, 86_400);
  });

  test("refuses traversal, absolute paths, symlink escapes, hidden and non-photo files", async () => {
    for (const path of [
      "../outside/secret.jpg",
      "sub/../../outside/secret.jpg",
      join(outside, "secret.jpg"),
      "escape.jpg",
      "escapedir/secret.jpg",
      ".hidden.jpg",
      "._b.jpg",
      "@eaDir/b.jpg/SYNOPHOTO_THUMB_XL.jpg",
      "notes.txt",
      "photo.heic",
      "drawing.svg",
      "sub",
      "missing.jpg",
      "",
      "a\0.jpg",
    ]) {
      assert.equal(await serve(path, 100, 100), null, `should refuse ${JSON.stringify(path)}`);
    }
  });

  test("allows a symlink that stays inside the folder", async () => {
    assert.ok(await serve("alias.jpg", 100, 100));
  });

  test("decodes every listed format", async () => {
    for (const name of ["a.png", "sub/deep/c.webp", "avif.avif"]) assert.ok(await serve(name, 100, 100), name);
  });
});

describe("resize", () => {
  test("covers the box, preserves aspect, output is JPEG", async () => {
    // 1000x500 into 256x256: the short side must reach 256, so 512x256, cropped by the browser.
    const asset = (await serve("b.jpg", 256, 256))!;
    assert.deepEqual(await dims(asset.body), { width: 512, height: 256, format: "jpeg" });
  });

  test("never upscales", async () => {
    const asset = (await serve("b.jpg", 4096, 4096))!;
    assert.deepEqual(await dims(asset.body), { width: 1000, height: 500, format: "jpeg" });
  });

  test("downscales to the smallest size that covers the bucketed box", async () => {
    const big = join(photos, "big.jpg");
    await writeFile(big, await jpeg(4000, 3000));
    // Request 1000x1000 -> bucket 1024x1024 -> cover scale 1024/3000.
    const asset = (await serve("big.jpg", 1000, 1000))!;
    const d = await dims(asset.body);
    assert.equal(d.height, 1024);
    assert.equal(d.width, Math.round(4000 * (1024 / 3000)));
  });

  test("clamps absurd and invalid sizes", async () => {
    const huge = (await serve("big.jpg", 99999, 99999))!;
    assert.deepEqual(await dims(huge.body), { width: 4000, height: 3000, format: "jpeg" });
    const tiny = (await serve("big.jpg", 1, 1))!;
    assert.equal((await dims(tiny.body)).height, 256);
    const garbage = (await provider.asset!(settings, ctx, "big.jpg", new URLSearchParams({ w: "abc" })))!;
    assert.equal((await dims(garbage.body)).height, 1920);
  });

  test("honours EXIF orientation", async () => {
    // 200x100: left half red, right half blue, tagged orientation 6 (rotate 90 clockwise to display).
    const left = await sharp({ create: { width: 100, height: 100, channels: 3, background: "#f00" } }).png().toBuffer();
    const right = await sharp({ create: { width: 100, height: 100, channels: 3, background: "#00f" } }).png().toBuffer();
    const tagged = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#000" } })
      .composite([{ input: left, left: 0, top: 0 }, { input: right, left: 100, top: 0 }])
      .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    await put("rotated.jpg", tagged);
    const asset = (await serve("rotated.jpg", 4096, 4096))!;
    assert.deepEqual(await dims(asset.body), { width: 100, height: 200, format: "jpeg" });
    const { data, info } = await sharp(asset.body).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => [0, 1, 2].map((c) => data[(y * info.width + x) * info.channels + c]!);
    const top = pixel(50, 20);
    const bottom = pixel(50, 180);
    assert.ok(top[0]! > 200 && top[2]! < 60, `top should be red, got ${top}`);
    assert.ok(bottom[2]! > 200 && bottom[0]! < 60, `bottom should be blue, got ${bottom}`);
  });
});

describe("cache", () => {
  test("second request is served from disk, and the file lands in cacheDir", async () => {
    await put("cached.jpg", await jpeg(3000, 2000));
    const before = new Set(await readdir(cacheDir));
    const first = (await serve("cached.jpg", 1024, 1024))!;
    const created = (await readdir(cacheDir)).filter((f) => !before.has(f));
    assert.equal(created.length, 1);
    assert.match(created[0]!, /^[0-9a-f]{64}\.jpg$/);

    const entry = join(cacheDir, created[0]!);
    const mtime = (await stat(entry)).mtimeMs;
    const second = (await serve("cached.jpg", 1024, 1024))!;
    assert.deepEqual(Buffer.from(second.body), Buffer.from(first.body));
    assert.deepEqual((await readdir(cacheDir)).filter((f) => !before.has(f)), created, "no new variant");
    assert.equal((await stat(entry)).mtimeMs, mtime, "a fresh hit does not rewrite the entry");
  });

  test("requests that bucket together share one entry; different buckets do not", async () => {
    await put("bucket.jpg", await jpeg(3000, 2000));
    const before = (await readdir(cacheDir)).length;
    await serve("bucket.jpg", 1000, 1000);
    await serve("bucket.jpg", 1020, 1010);
    assert.equal((await readdir(cacheDir)).length, before + 1);
    await serve("bucket.jpg", 1100, 1000);
    assert.equal((await readdir(cacheDir)).length, before + 2);
  });

  test("replacing the file under the same name is noticed", async () => {
    await put("swap.jpg", await jpeg(2000, 2000, "#f00"));
    const red = (await serve("swap.jpg", 512, 512))!;
    await put("swap.jpg", await jpeg(2000, 2000, "#00f"));
    // Same size in bytes is possible, so make sure the mtime really moves.
    const future = new Date(Date.now() + 5000);
    await utimes(join(photos, "swap.jpg"), future, future);
    const blue = (await serve("swap.jpg", 512, 512))!;
    const sample = async (body: Uint8Array) => (await sharp(body).extract({ left: 10, top: 10, width: 1, height: 1 }).raw().toBuffer()).subarray(0, 3);
    const [r, b] = [await sample(red.body), await sample(blue.body)];
    assert.ok(r[0]! > 200 && r[2]! < 60, `expected red, got ${r}`);
    assert.ok(b[2]! > 200 && b[0]! < 60, `expected blue, got ${b}`);
  });

  test("identical concurrent requests share one resize", async () => {
    await put("burst.jpg", await jpeg(3000, 2000));
    const results = await Promise.all(Array.from({ length: 6 }, () => serve("burst.jpg", 1536, 1536)));
    assert.ok(results.every((r) => r!.body === results[0]!.body), "all callers get the same buffer");
  });

  test("pruneCache evicts least recently used first and sweeps stale temp files", async () => {
    const dir = join(base, "prune");
    await mkdir(dir);
    const now = Date.now();
    for (const [name, ageMs] of [["old.jpg", 3000], ["mid.jpg", 2000], ["new.jpg", 1000]] as const) {
      await writeFile(join(dir, name), Buffer.alloc(100));
      const t = new Date(now - ageMs * 1000);
      await utimes(join(dir, name), t, t);
    }
    await writeFile(join(dir, "stale.jpg.1.tmp"), "x");
    const stale = new Date(now - 3_600_000);
    await utimes(join(dir, "stale.jpg.1.tmp"), stale, stale);
    await writeFile(join(dir, "live.jpg.2.tmp"), "x");

    await pruneCache(dir, 250); // 300 bytes > 250: drop oldest until <= 200
    assert.deepEqual((await readdir(dir)).sort(), ["live.jpg.2.tmp", "mid.jpg", "new.jpg"]);

    await pruneCache(dir, 10_000);
    assert.deepEqual((await readdir(dir)).sort(), ["live.jpg.2.tmp", "mid.jpg", "new.jpg"]);
  });
});

describe("limiter", () => {
  test("never runs more than the limit at once and finishes everything", async () => {
    const run = createLimiter(2);
    let active = 0;
    let peak = 0;
    const done = await Promise.all(
      Array.from({ length: 7 }, (_, i) =>
        run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active -= 1;
          return i;
        }),
      ),
    );
    assert.equal(peak, 2);
    assert.deepEqual(done, [0, 1, 2, 3, 4, 5, 6]);
  });

  test("a failing task frees its slot", async () => {
    const run = createLimiter(1);
    await assert.rejects(run(() => Promise.reject(new Error("boom"))), /boom/);
    assert.equal(await run(async () => "ok"), "ok");
  });
});
