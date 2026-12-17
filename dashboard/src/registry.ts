import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { WidgetProvider } from "./types.ts";

/**
 * Providers are discovered, not listed: every src/widgets/<type>.ts that exports
 * `provider` is registered under provider.type. Adding a widget touches no core file.
 */
export async function loadProviders(dir: string): Promise<Map<string, WidgetProvider>> {
  const providers = new Map<string, WidgetProvider>();
  const files = readdirSync(dir).filter((f) => /^[a-z0-9-]+\.ts$/.test(f));
  for (const file of files.sort()) {
    const mod = (await import(pathToFileURL(join(dir, file)).href)) as { provider?: WidgetProvider };
    const provider = mod.provider;
    if (!provider) continue;
    const expected = file.replace(/\.ts$/, "");
    if (provider.type !== expected) {
      throw new Error(`src/widgets/${file}: provider.type is "${provider.type}", expected "${expected}"`);
    }
    providers.set(provider.type, provider);
  }
  return providers;
}
