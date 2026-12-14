import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { electronSandboxArgs } from "@aidoc-collab/shared";

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const desktop = resolve(fileURLToPath(new URL("../", import.meta.url)));
const child = spawn(electron, [...electronSandboxArgs(), desktop, ...process.argv.slice(2)], {
  env, stdio: "inherit", windowsHide: true,
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => child.kill(signal));
}
child.once("exit", (code) => { process.exitCode = code ?? 1; });
child.once("error", (error) => {
  console.error("AI 协作文档启动失败", error);
  process.exitCode = 1;
});
