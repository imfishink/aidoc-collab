import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function createMockT3(scratch) {
  const cli = join(scratch, process.platform === "win32" ? "mock t3.cjs" : "mock t3");
  const log = join(scratch, "t3-messages.jsonl");
  const mode = join(scratch, "t3-mode");
  await writeFile(cli, `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (JSON.stringify(args) === '["thread","send","--help"]') process.exit(0);
if (args[0] !== "thread" || args[1] !== "send" || args[2] !== "--json" || args[4] !== "-" || args.length !== 5) process.exit(8);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, message: readFileSync(0, "utf8") }) + "\\n");
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
if (mode === "failed") {
  console.error("原会话已关闭");
  process.exit(2);
}
if (mode === "timeout") setTimeout(() => {}, 30_000);
else console.log(mode === "malformed" ? "missing receipt" : JSON.stringify({ delivery: mode }));
`, { mode: 0o700 });
  await writeFile(mode, "queued");
  return { cli, log, mode };
}
