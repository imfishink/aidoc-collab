import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { getTrustedBindingsPath } from "@aidoc-collab/shared";
import type { ReviewSubmissionRecord, TrustedThreadBinding } from "@aidoc-collab/shared";
import type { BindingInput, T3Delivery } from "./api.js";
import { errno, RequestError, writeDiscovery } from "./store.js";

function bindingsPath() {
  return process.env.AIDOC_BINDINGS_PATH ? resolve(process.env.AIDOC_BINDINGS_PATH) : getTrustedBindingsPath();
}

function validThreadId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(id);
}

function isBinding(value: unknown): value is TrustedThreadBinding {
  if (!value || typeof value !== "object") return false;
  const b = value as Partial<TrustedThreadBinding>;
  return typeof b.documentPath === "string" && b.host === "t3" && validThreadId(b.threadId)
    && (b.threadTitle === undefined || typeof b.threadTitle === "string")
    && typeof b.enabled === "boolean" && typeof b.boundAt === "string" && typeof b.updatedAt === "string";
}

async function readBindings(path: string): Promise<TrustedThreadBinding[]> {
  try {
    if (!(await lstat(dirname(path))).isDirectory()) throw new Error("T3 绑定目录须为本机配置目录");
    if (!(await lstat(path)).isFile()) throw new Error("T3 绑定配置须为本机文件");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("T3 绑定配置须为本机文件");
      const data: unknown = JSON.parse(await file.readFile("utf8"));
      if (Array.isArray(data) && data.every(isBinding)) return data;
      throw new Error("T3 绑定配置格式无效");
    } finally {
      await file.close();
    }
  } catch (error) {
    if (errno(error, "ENOENT")) return [];
    throw error;
  }
}

export async function getBinding(documentPath: string) {
  return (await readBindings(bindingsPath())).find((binding) => binding.documentPath === documentPath) ?? null;
}

export async function saveBinding(documentPath: string, input: BindingInput | null): Promise<TrustedThreadBinding | null> {
  const path = bindingsPath();
  const bindings = await readBindings(path);
  const other = bindings.filter((binding) => binding.documentPath !== documentPath);
  if (input === null) {
    if (other.length !== bindings.length) await writeDiscovery(path, JSON.stringify(other, null, 2) + "\n");
    return null;
  }
  const threadId = typeof input?.threadId === "string" ? input.threadId.trim() : "";
  if (!validThreadId(threadId) || typeof input.enabled !== "boolean"
    || (input.threadTitle !== undefined && typeof input.threadTitle !== "string")) {
    throw new RequestError("请输入有效的 T3 threadId");
  }
  const previous = bindings.find((binding) => binding.documentPath === documentPath);
  const threadTitle = input.threadTitle?.trim() ?? (previous?.threadId === threadId ? previous.threadTitle : undefined);
  const updatedAt = new Date().toISOString();
  const binding: TrustedThreadBinding = {
    documentPath, host: "t3", threadId, enabled: input.enabled,
    ...(threadTitle ? { threadTitle } : {}),
    boundAt: previous?.threadId === threadId ? previous.boundAt : updatedAt,
    updatedAt,
  };
  await writeDiscovery(path, JSON.stringify([...other, binding], null, 2) + "\n");
  return binding;
}

type CliResult =
  | { status: "exited"; code: number | null; stdout: string; stderr: string }
  | { status: "timeout" | "error"; reason: string };

function runCli(cli: string, args: string[], timeoutMs: number, input?: string): Promise<CliResult> {
  return new Promise((done) => {
    const nodeScript = process.platform === "win32" && extname(cli).toLowerCase() === ".cjs";
    const child = nodeScript
      ? spawn(process.execPath, [cli, ...args], { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } })
      : spawn(cli, args, { windowsHide: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: string) => { stdout = (stdout + chunk).slice(0, 1024 * 1024); });
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, 4096); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ status: "timeout", reason: "T3 CLI 响应超时" });
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ status: "error", reason: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ status: "exited", code, stdout, stderr });
    });
    // 提前退出的 CLI 可能关闭 stdin，实际送达状态仍以退出码和回执为准。
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  });
}

export async function detectT3Cli() {
  const executable = process.platform === "win32" ? "t3.exe" : "t3";
  const candidates = [
    process.env.T3CODE_CLI_PATH,
    join(homedir(), ".local", "bin", executable),
    join(homedir(), ".t3", "bin", executable),
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((directory) => join(directory, executable)),
  ];
  for (const candidate of new Set(candidates.filter((path): path is string => !!path).map((path) => resolve(path)))) {
    try {
      await access(candidate, constants.X_OK);
      if (!(await stat(candidate)).isFile()) continue;
    } catch {
      continue;
    }
    const probe = await runCli(candidate, ["thread", "send", "--help"], 2000);
    if (probe.status === "exited" && probe.code === 0) return candidate;
  }
  return null;
}

function submissionMessage(record: ReviewSubmissionRecord, outboxPath: string) {
  const { groups, ungrouped, rejectedSuggestions } = record.submission;
  const { changes, comments } = groups.reduce((total, group) => ({
    changes: total.changes + group.changes.length,
    comments: total.comments + group.comments.length,
  }), { changes: ungrouped.changes.length, comments: ungrouped.comments.length });
  return [
    "用户已提交文档审阅，请读取提交文件继续下一轮。",
    "文档：" + record.documentPath,
    "submissionId：" + record.submissionId,
    "提交文件：" + outboxPath,
    `本次有 ${changes} 条改动、${comments} 条批注、${rejectedSuggestions?.length ?? 0} 条拒绝反馈。`,
    "用户留言：" + (record.note?.trim() || "无"),
  ].join("\n");
}

export async function notifyT3(
  record: ReviewSubmissionRecord, outboxPath: string, timeoutMs = 15_000,
): Promise<T3Delivery> {
  try {
    const binding = await getBinding(record.documentPath);
    if (!binding) return { status: "unbound" };
    if (!binding.enabled) return { status: "disabled" };
    const cli = await detectT3Cli();
    if (!cli) return { status: "failed", reason: "未检测到可用的 t3 CLI" };
    const result = await runCli(cli, ["thread", "send", "--json", binding.threadId, "-"], timeoutMs,
      submissionMessage(record, outboxPath));
    if (result.status !== "exited") {
      return { status: result.status === "timeout" ? "uncertain" : "failed", reason: result.reason };
    }
    if (result.code !== 0) {
      return { status: "failed", reason: result.stderr.trim().split("\n")[0] || `T3 CLI 退出状态 ${result.code ?? "未知"}` };
    }
    try {
      const receipt = JSON.parse(result.stdout);
      if (receipt?.delivery === "queued" || receipt?.delivery === "answered") return { status: receipt.delivery };
      return { status: "sent" };
    } catch {
      // 进程可能已发出消息，保留提交并交由用户检查会话。
    }
    return { status: "uncertain", reason: "无法解析 T3 回执" };
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
