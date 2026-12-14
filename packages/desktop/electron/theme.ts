import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { errno, writeDiscovery } from "./store.js";

export const themeBackground = { dark: "#18191C", light: "#FAF9F5" } as const;
export type Theme = keyof typeof themeBackground;

export function isTheme(value: unknown): value is Theme {
  return value === "dark" || value === "light";
}

export function getThemeOverride(args: readonly string[]): Theme | undefined {
  const value = args.find((arg) => arg.startsWith("--theme="))?.slice("--theme=".length);
  return isTheme(value) ? value : undefined;
}

export function getPreferencesPath() {
  const override = process.env.AIDOC_PREFERENCES_PATH;
  return override ? resolve(override) : join(homedir(), ".aidoc-collab", "preferences.json");
}

export async function readThemePreference(path: string): Promise<Theme> {
  try {
    const preferences = JSON.parse(await readFile(path, "utf8")) as { theme?: unknown } | null;
    return isTheme(preferences?.theme) ? preferences.theme : "dark";
  } catch (error) {
    if (!(error instanceof SyntaxError) && !errno(error, "ENOENT")) {
      console.error("读取主题偏好失败", error);
    }
    return "dark";
  }
}

export function writeThemePreference(path: string, theme: Theme) {
  return writeDiscovery(path, JSON.stringify({ theme }) + "\n");
}
