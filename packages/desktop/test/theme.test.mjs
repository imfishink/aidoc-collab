import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getThemeOverride, isTheme, readThemePreference, writeThemePreference } from "../electron/theme.ts";

test("启动参数只识别亮色和暗色主题", () => {
  assert.equal(getThemeOverride(["--demo=ai", "--theme=light"]), "light");
  assert.equal(getThemeOverride(["--theme=dark"]), "dark");
  for (const args of [[], ["--theme=system"], ["--theme"], ["--theme=dark=extra"]]) {
    assert.equal(getThemeOverride(args), undefined);
  }
  assert.equal(isTheme({ theme: "light" }), false);
});

test("主题偏好默认暗色，可恢复损坏配置并原子更新", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "aidoc-theme-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "本机偏好", "preferences.json");
  assert.equal(await readThemePreference(path), "dark");
  await assert.rejects(stat(path), { code: "ENOENT" });

  await writeThemePreference(path, "light");
  assert.equal(await readThemePreference(path), "light");
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  for (const contents of ["{", "null", '{"theme":"system"}']) {
    await writeFile(path, contents);
    assert.equal(await readThemePreference(path), "dark");
  }
  await writeThemePreference(path, "dark");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { theme: "dark" });
});
