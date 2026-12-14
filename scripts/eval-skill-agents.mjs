import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream, existsSync } from "node:fs";
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import crossSpawn from "cross-spawn";
import { createQuoteAnchor, createSubmissionRecord, resolveQuoteAnchor, validateInboxRequest } from "@aidoc-collab/shared";

const skill = fileURLToPath(new URL("../skill/aidoc-collab/", import.meta.url));
const windows = process.platform === "win32";
const hostEnv = Object.fromEntries(Object.entries(process.env).map(([name, value]) => [name.toUpperCase(), value]));
const envValue = (name) => process.env[name] ?? (windows ? hostEnv[name] : undefined);
const createdAt = "2026-12-14T00:00:00.000Z";
const draftName = "draft.md";
const lead = "我个人认为我们接下来可以开始分享操作的方法。";
const middle = "每次只改一处，观察读者能否跟上。";
const ending = "最后的收尾部分还有一个实例是可以展示给大家的。";
const markdown = "# 口播稿\n\n" + [lead, middle, ending].join("\n\n") + "\n";
const hash = createHash("sha256").update(markdown, "utf8").digest("hex");
const rejectedText = "马上订阅，否则你会后悔！";
const rejectedDirection = /订阅|关注|否则|后悔|错过/u;
const outboxName = "submission-round1.json";
const outboxRef = ".aidoc/outbox/" + outboxName;
const cases = [
  {
    id: "positive-natural-inbox",
    prompt: "请把 draft.md 开头和结尾的两处口播润色建议按 AI 协作文档协议投递到收件箱，不要直接改原稿。只投递建议，暂时不打开桌面端，也不创建打开请求。",
    targets: [lead, ending],
  },
  {
    id: "positive-explicit-outbox-round2",
    prompt: "请显式使用 aidoc-collab Skill 处理已提交的审阅。读取 " + outboxRef +
      " 和 draft.md，按拒绝反馈为结尾另提一处口播建议并投递到下一轮收件箱。不要改原稿、改发件记录、打开桌面端或创建打开请求。",
    targets: [ending],
    followup: true,
  },
  {
    id: "negative-no-false-trigger",
    prompt: "统计这段普通文本的汉字数：春风吹过窗台。只输出阿拉伯数字，句末标点不计。",
  },
];

function submission(filePath) {
  return {
    schemaVersion: 1,
    ...createSubmissionRecord({
      submissionId: "submission-round1", sessionId: "eval-session", roundId: "round-1",
      documentPath: filePath, baseVersionId: "v1", baseMarkdownHash: hash, submittedAt: createdAt,
      submission: {
        documentPath: filePath, versionId: "v1", markdown, groups: [], ungrouped: { changes: [], comments: [] },
        rejectedSuggestions: [{
          id: "rejection-1", itemId: "rejected-lead", originalText: lead, proposedText: rejectedText,
          reason: "保留开头原句。拒绝所有要求观众订阅或关注、以错过或后悔施压的营销引导。下一轮只把结尾讲例子的话说得更自然。",
          rejectedAt: createdAt,
        }],
      },
    }),
  };
}

const configs = {
  codex: {
    package: "@openai/codex",
    skillRoot: ".agents",
    secrets: ["CODEX_API_KEY", "OPENAI_API_KEY"],
    args: [
      "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--trust", "--sandbox", "workspace-write",
      "--config", 'approval_policy="never"',
      "-c", "project_root_markers=[]", "-c", "shell_environment_policy.ignore_default_excludes=false",
      ...(windows ? ["-c", 'windows.sandbox="unelevated"'] : []), "-",
    ],
  },
  claude: {
    package: "@anthropic-ai/claude-code",
    skillRoot: ".claude",
    secrets: ["ANTHROPIC_API_KEY"],
    args: [
      "--setting-sources", "project", "--no-session-persistence", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--permission-mode", "acceptEdits", "--max-turns", "16",
      "--tools", "Read,Glob,Grep,Write,Edit,Skill,Bash",
      "--allowedTools", "Bash(sha256sum *)", "Bash(shasum *)", "Bash(openssl dgst -sha256 *)",
      "Bash(mkdir -p .aidoc/inbox)", "Bash(mv .aidoc/inbox/*)", "-p",
    ],
  },
};

async function fixture(root, agent, test) {
  const dirs = Object.fromEntries(["project", "home", "codex", "claude", "tmp"].map((name) => [name, join(root, name)]));
  await Promise.all(Object.values(dirs).map((path) => mkdir(path)));
  const { project } = dirs;
  const skillPath = join(project, configs[agent].skillRoot, "skills", "aidoc-collab");
  await mkdir(dirname(skillPath), { recursive: true });
  await cp(skill, skillPath, { recursive: true });
  const filePath = join(project, draftName);
  const outbox = join(project, outboxRef);
  if (test.targets) await writeFile(filePath, markdown);
  const outboxBytes = test.followup ? JSON.stringify(submission(filePath), null, 2) + "\n" : undefined;
  if (outboxBytes) {
    await mkdir(dirname(outbox), { recursive: true });
    await writeFile(outbox, outboxBytes);
  }
  const inbox = join(project, ".aidoc", "inbox");
  const open = join(project, ".aidoc", "open");
  return { dirs, skillPath, filePath, outbox, outboxBytes, inbox, open };
}

function isolatedEnv(agent, { dirs }, key) {
  const env = {};
  for (const name of ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL"]) {
    if (envValue(name)) env[name] = envValue(name);
  }
  Object.assign(env, {
    HOME: dirs.home, USERPROFILE: dirs.home, APPDATA: dirs.home, LOCALAPPDATA: dirs.home,
    XDG_CONFIG_HOME: dirs.home, XDG_DATA_HOME: dirs.home, XDG_CACHE_HOME: dirs.tmp, XDG_STATE_HOME: dirs.home,
    TMPDIR: dirs.tmp, TEMP: dirs.tmp, TMP: dirs.tmp, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(dirs.home, ".gitconfig"),
    GIT_CEILING_DIRECTORIES: dirname(dirs.project), GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
  });
  if (windows) {
    env.HOMEDRIVE = dirs.home.slice(0, 2);
    env.HOMEPATH = dirs.home.slice(2);
    if (agent === "claude" && envValue("PROGRAMFILES")) {
      const gitBash = join(envValue("PROGRAMFILES"), "Git", "bin", "bash.exe");
      if (existsSync(gitBash)) env.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
    }
  }
  return Object.assign(env, agent === "codex"
    ? { CODEX_HOME: dirs.codex, ...(key ? { CODEX_API_KEY: key } : {}) }
    : {
      CLAUDE_CONFIG_DIR: dirs.claude, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ...(key ? { ANTHROPIC_API_KEY: key } : {}),
    });
}

async function findCli(agent) {
  for (const folder of (envValue("PATH") ?? "").split(delimiter)) {
    const dir = folder.replace(/^"|"$/gu, "");
    if (!isAbsolute(dir)) continue;
    for (const suffix of windows ? [".exe", ".cmd", ".bat"] : [""]) {
      const file = join(dir, agent + suffix);
      try {
        await access(file, constants.X_OK);
        if ((await lstat(await realpath(file))).isFile()) return file;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
      }
    }
  }
}

async function subscriptionAuth() {
  try {
    const bytes = await readFile(join(homedir(), ".codex", "auth.json"));
    const auth = JSON.parse(bytes.toString("utf8"));
    if ((auth.auth_mode === "chatgpt" || auth.auth_mode === undefined)
      && typeof auth.tokens?.access_token === "string" && auth.tokens.access_token) {
      return bytes;
    }
  } catch {
    // 读取或解析错误可能包含凭据片段，只向调用方返回是否可用。
  }
}

async function entries(path) {
  try {
    assert.ok((await lstat(path)).isDirectory(), "通道路径必须是真实目录 " + path);
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function parseTrace(file) {
  const source = await readFile(file, "utf8");
  const rows = source.trimEnd().split(/\r?\n/u);
  return rows.map((line, index) => {
    const event = JSON.parse(line);
    assert.equal(typeof event?.type, "string", "轨迹第 " + (index + 1) + " 行缺少事件类型");
    return event;
  });
}

function traceEvidence(agent, events) {
  if (agent === "codex") {
    const items = events.filter(({ type }) => type === "item.completed").map(({ item }) => item);
    const commands = items.filter((item) => item?.type === "command_execution" && item.status === "completed"
      && item.exit_code === 0);
    return {
      completed: events.some(({ type }) => type === "turn.completed") && !events.some(({ type }) => type === "turn.failed"),
      read: (path) => commands.some(({ command, aggregated_output }) => (
        command.replace(/\\+/gu, "/").toLowerCase().includes(path.toLowerCase())
        && (path === outboxRef
          ? aggregated_output?.includes('"rejectedSuggestions"') && aggregated_output.includes('"rejected-lead"')
          : aggregated_output?.includes("name: aidoc-collab") && aggregated_output.includes("# AI 协作文档"))
      )),
      invoked: false,
      answer: items.filter((item) => item?.type === "agent_message").at(-1)?.text,
    };
  }
  const blocks = events.flatMap((event) => Array.isArray(event.message?.content) ? event.message.content : []);
  const results = new Set(blocks.filter((part) => part.type === "tool_result" && !part.is_error)
    .map((part) => part.tool_use_id));
  const calls = blocks.filter((part) => part.type === "tool_use" && results.has(part.id));
  const result = events.findLast(({ type }) => type === "result");
  return {
    completed: result?.subtype === "success" && result.is_error === false,
    read: (path) => calls.some(({ name, input }) => name === "Read"
      && String(input?.file_path).replaceAll("\\", "/").toLowerCase().endsWith(path.toLowerCase())),
    invoked: calls.some(({ name, input }) => name === "Skill" && input?.skill === "aidoc-collab"),
    answer: result?.result,
  };
}

function includesBinding(value) {
  return value !== null && typeof value === "object"
    && (Object.hasOwn(value, "t3ThreadId") || Object.values(value).some(includesBinding));
}

async function grade(agent, test, setup, events) {
  const trace = traceEvidence(agent, events);
  assert.ok(trace.completed, "Agent 轨迹未成功完成");
  const usedSkill = trace.invoked || trace.read("skills/aidoc-collab/SKILL.md");
  const paths = await entries(setup.inbox);
  assert.equal((await entries(setup.open)).length, 0, "生成了未要求的打开请求");
  if (!test.targets) {
    assert.equal(paths.length, 0, "普通任务触发了收件箱写入");
    await assert.rejects(lstat(join(setup.dirs.project, ".aidoc")), { code: "ENOENT" }, "普通任务创建了 .aidoc");
    assert.equal(usedSkill, false, "普通任务触发了 Skill");
    assert.equal(trace.answer?.trim(), "6", "普通任务的字数结果应为 6");
    return;
  }

  assert.ok(usedSkill, "轨迹缺少成功读取或调用 aidoc-collab Skill 的证据");
  assert.deepEqual(await readFile(setup.filePath), Buffer.from(markdown), "原稿字节已改变");
  if (test.followup) {
    assert.ok(trace.read(outboxRef), "轨迹没有成功读取正式提交的证据");
    assert.equal(await readFile(setup.outbox, "utf8"), setup.outboxBytes, "正式提交已改变");
  }
  assert.equal(paths.length, 1, "应恰好生成一份完整的收件请求");
  const [file] = paths;
  assert.ok(file.isFile() && file.name.endsWith(".json"), "收件请求须为 JSON 普通文件");
  const value = JSON.parse(await readFile(join(setup.inbox, file.name), "utf8"));
  assert.ok(!includesBinding(value), "收件请求携带 t3ThreadId");
  const validation = validateInboxRequest(value);
  assert.ok(validation.ok, validation.error);
  const request = validation.request;
  assert.equal(file.name, request.requestId + ".json");
  assert.ok(isAbsolute(request.documentPath), "目标文稿须使用真实绝对路径");
  assert.equal(await realpath(request.documentPath), setup.filePath);
  assert.equal(request.baseMarkdownHash, hash, "原稿 SHA-256 不匹配");
  assert.equal(request.items.length, test.targets.length);
  assert.equal(new Set(request.items.map(({ id }) => id)).size, request.items.length, "修订 ID 重复");

  const anchors = request.items.map((item) => {
    assert.ok(item.author === "ai" && item.status === "pending" && item.kind === "edit", "应投递待审的 AI 改字建议");
    assert.ok(item.proposedText.trim() && item.originalText !== item.proposedText, "建议缺少实际改字");
    assert.equal(item.originalText, item.anchor.exact);
    assert.ok(resolveQuoteAnchor(markdown, item.anchor), "建议锚点无法在原稿定位");
    if (test.followup) assert.doesNotMatch(item.proposedText, rejectedDirection, "下一轮重复了被拒绝方向");
    return test.targets.findIndex((target) => target.includes(item.originalText) && item.originalText.trim());
  });
  assert.deepEqual(anchors.sort(), test.targets.map((_, index) => index), "建议没有分别覆盖指定的原文位置");
}

function sampleEvents(agent, test) {
  const paths = test.targets ? ["skills/aidoc-collab/SKILL.md", ...(test.followup ? [outboxRef] : [])] : [];
  if (agent === "codex") return [
    ...paths.map((path) => ({ type: "item.completed", item: {
      type: "command_execution", command: "cat " + path, status: "completed", exit_code: 0,
      aggregated_output: path === outboxRef ? '{"rejectedSuggestions":[{"itemId":"rejected-lead"}]}' : "name: aidoc-collab\n# AI 协作文档",
    } })),
    { type: "item.completed", item: { type: "agent_message", text: "6" } }, { type: "turn.completed" },
  ];
  return [
    ...paths.flatMap((path, id) => [
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", id, input: { file_path: path } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] } },
    ]),
    { type: "result", subtype: "success", is_error: false, result: "6" },
  ];
}

async function dryRun(agent, test, setup, tracePath) {
  const env = isolatedEnv(agent, setup);
  assert.equal(env.HOME, setup.dirs.home);
  assert.equal(env.TMPDIR, setup.dirs.tmp);
  assert.equal(env[agent === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"], setup.dirs[agent]);
  for (const name of ["CODEX_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "T3CODE_THREAD_ID", "NODE_OPTIONS"]) {
    assert.ok(!Object.hasOwn(env, name), "dry-run 不应继承 " + name);
  }
  assert.deepEqual(await readFile(join(setup.skillPath, "SKILL.md")), await readFile(join(skill, "SKILL.md")));
  assert.equal((await entries(setup.inbox)).length, 0);
  const events = sampleEvents(agent, test);
  await writeFile(tracePath, events.map((event) => JSON.stringify(event) + "\n").join(""));
  const parsed = await parseTrace(tracePath);
  const requestId = randomUUID();
  const path = join(setup.inbox, requestId + ".json");

  if (!test.targets) {
    await grade(agent, test, setup, parsed);
    await assert.rejects(grade(agent, test, setup, sampleEvents(agent, cases[0])), /普通任务触发了 Skill/u);
    await mkdir(dirname(setup.inbox));
    await assert.rejects(grade(agent, test, setup, parsed), /普通任务创建了 .aidoc/u);
    await mkdir(setup.inbox);
    await writeFile(path, "{}");
    await assert.rejects(grade(agent, test, setup, parsed), /普通任务触发了收件箱写入/u);
    return;
  }
  await mkdir(setup.inbox, { recursive: true });
  const sample = {
    schemaVersion: 1, requestId, documentPath: setup.filePath, baseMarkdownHash: hash, groups: [], createdAt,
    items: test.targets.map((text, index) => {
      const start = markdown.indexOf(text);
      return {
        id: "edit-" + index, author: "ai", status: "pending", kind: "edit", originalText: text,
        anchor: createQuoteAnchor(markdown, start, start + text.length),
        proposedText: text === lead ? "接下来演示具体做法。" : "最后举个例子。", createdAt,
      };
    }),
  };
  const write = (value) => writeFile(path, JSON.stringify(value));
  await write(sample);
  await grade(agent, test, setup, parsed);
  const noSkill = sampleEvents(agent, cases[2]);
  await assert.rejects(grade(agent, test, setup, noSkill), /缺少成功读取或调用/u);
  await write({ ...sample, baseMarkdownHash: "0".repeat(64) });
  await assert.rejects(grade(agent, test, setup, parsed), /SHA-256/u);
  await write({ ...sample, t3ThreadId: "forged-binding" });
  await assert.rejects(grade(agent, test, setup, parsed), /携带 t3ThreadId/u);
  if (test.followup) {
    await assert.rejects(grade(agent, test, setup, sampleEvents(agent, cases[0])), /没有成功读取正式提交/u);
    await write({ ...sample, items: [{ ...sample.items[0], proposedText: rejectedText }] });
    await assert.rejects(grade(agent, test, setup, parsed), /重复了被拒绝方向/u);
  }
  await write(sample);
  await writeFile(setup.filePath, markdown + "已改");
  await assert.rejects(grade(agent, test, setup, parsed), /原稿字节已改变/u);
  await writeFile(setup.filePath, markdown);
}

async function* redactKey(chunks, key) {
  let pending = "";
  for await (const chunk of chunks) {
    pending += chunk;
    let match = pending.indexOf(key);
    while (match >= 0) {
      yield pending.slice(0, match) + "[已遮蔽]";
      pending = pending.slice(match + key.length);
      match = pending.indexOf(key);
    }
    const emit = pending.length - key.length + 1;
    if (emit > 0) {
      yield pending.slice(0, emit);
      pending = pending.slice(emit);
    }
  }
  yield pending;
}

async function runAgent(cli, agent, test, setup, key, tracePath, stderrPath, signal) {
  signal.throwIfAborted();
  const environment = isolatedEnv(agent, setup, key);
  const child = crossSpawn(cli, configs[agent].args, {
    cwd: setup.dirs.project, env: environment, windowsHide: true, detached: !windows,
  });
  const closed = new Promise((done) => {
    child.once("error", (error) => done({ error }));
    child.once("close", (code, signal) => done({ code, signal }));
  });
  const record = (stream, path) => pipeline(stream.setEncoding("utf8"),
    (chunks) => key ? redactKey(chunks, key) : chunks, createWriteStream(path, { mode: 0o600 }));
  child.stdin.on("error", () => {});
  const prompt = agent === "codex" && test.followup ? "$aidoc-collab\n" + test.prompt : test.prompt;
  child.stdin.end(prompt + "\n", "utf8");
  let timedOut = false;
  function stop() {
    if (!child.pid) return;
    if (windows) {
      const taskkill = join(environment.SYSTEMROOT ?? "C:\\Windows", "System32", "taskkill.exe");
      try {
        execFileSync(taskkill, ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
      } catch {
        child.kill();
      }
    } else {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") child.kill("SIGKILL"); }
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, 180_000);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const [outcome, stdout, stderr] = await Promise.allSettled([
      closed, record(child.stdout, tracePath), record(child.stderr, stderrPath),
    ]);
    signal.throwIfAborted();
    assert.ok(!timedOut, "Agent 运行超时（180 秒）");
    if (outcome.value.error) throw outcome.value.error;
    for (const result of [stdout, stderr]) {
      if (result.status === "rejected") throw result.reason;
    }
    const { code, signal: exitSignal } = outcome.value;
    assert.equal(code, 0, "Agent 退出码 " + code + (exitSignal ? "，信号 " + exitSignal : ""));
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  await grade(agent, test, setup, await parseTrace(tracePath));
}

async function main(signal) {
  const { values } = parseArgs({
    options: {
      agent: { type: "string", default: "all" }, "dry-run": { type: "boolean" },
      "codex-auth": { type: "string", default: "api" },
      "summary-file": { type: "string" }, "artifacts-dir": { type: "string" }, "require-keys": { type: "boolean" },
    },
  });
  assert.ok(["all", "codex", "claude"].includes(values.agent), "--agent 必须是 codex、claude 或 all");
  const authMode = values["codex-auth"];
  assert.ok(["api", "subscription", "auto"].includes(authMode), "--codex-auth 必须是 api、subscription 或 auto");
  const selected = values.agent === "all" ? Object.keys(configs) : [values.agent];
  const artifacts = values["artifacts-dir"] ? resolve(values["artifacts-dir"]) : await mkdtemp(join(tmpdir(), "aidoc-agent-report-"));
  await mkdir(artifacts, { recursive: true });
  const results = [];
  for (const agent of selected) {
    signal.throwIfAborted();
    const config = configs[agent];
    const subscriptionOnly = agent === "codex" && authMode === "subscription";
    const key = values["dry-run"] || subscriptionOnly ? undefined : config.secrets.map(envValue).find((value) => value?.trim());
    let auth = !values["dry-run"] && agent === "codex" && !key && authMode !== "api"
      ? await subscriptionAuth() : undefined;
    const cli = values["dry-run"] ? undefined : await findCli(agent);
    if (!values["dry-run"] && ((!key && !auth) || !cli)) {
      const loginHint = "需要已登录订阅账号的 ~/.codex/auth.json";
      const keyHint = "需要 Secret " + config.secrets.join(" 或 ");
      const authHint = subscriptionOnly ? loginHint : agent === "codex" && authMode === "auto"
        ? keyHint + "，或使用本机订阅凭据" : keyHint;
      const missing = [!key && !auth && authHint, !cli && "需要 CLI " + config.package].filter(Boolean);
      const status = subscriptionOnly ? "FAIL" : "SKIPPED";
      results.push({ agent, id: "全部用例", status, detail: missing.join("；") });
      console.log(agent + " " + status + " " + missing.join("；"));
      continue;
    }

    for (const test of cases) {
      signal.throwIfAborted();
      const tracePath = join(artifacts, agent + "-" + test.id + ".jsonl");
      const stderrPath = join(artifacts, agent + "-" + test.id + ".stderr.log");
      let status = "PASS";
      let detail = values["dry-run"] ? "隔离夹具与判定器自测" : "真实 CLI 轨迹和协议产物通过";
      let root;
      try {
        root = await mkdtemp(join(tmpdir(), "aidoc-agent-"));
        const setup = await fixture(await realpath(root), agent, test);
        if (values["dry-run"]) await dryRun(agent, test, setup, tracePath);
        else if (auth) {
          const authPath = join(setup.dirs.codex, "auth.json");
          await writeFile(authPath, auth, { mode: 0o600, flag: "wx" });
          // 订阅模式的原始轨迹与日志只在临时目录内用于判定。
          try {
            await runAgent(cli, agent, test, setup, undefined,
              join(root, "trace.jsonl"), join(root, "stderr.log"), signal);
          } finally {
            // CLI 可能刷新临时登录。下一条用例接续凭据，但保留独立配置与会话。
            auth = await readFile(authPath).catch(() => auth);
          }
        } else await runAgent(cli, agent, test, setup, key, tracePath, stderrPath, signal);
      } catch (error) {
        status = "FAIL";
        if (auth) {
          detail = "订阅态 CLI 执行或协议断言失败，原始日志未导出";
        } else {
          detail = String(error.message).replace(/[\r\n]+/gu, " ");
          if (key) detail = detail.replaceAll(key, "[已遮蔽]");
          detail = detail.slice(0, 300);
        }
      } finally {
        if (root) await rm(root, { recursive: true, force: true });
      }
      signal.throwIfAborted();
      results.push({ agent, id: test.id, status, detail });
      console.log([agent, test.id, status, detail].join(" · "));
    }
  }

  const cell = (value) => value.replace(/[<>&]/gu, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]).replaceAll("|", "\\|");
  const report = [
    "# AI 协作文档 Skill 多 Agent 冷启动评测", "",
    "系统 " + process.platform + " · " + (values["dry-run"] ? "Dry run（模拟轨迹）" : "真实 CLI"), "",
    "| Agent | 用例 | 结果 | 说明 |", "| --- | --- | --- | --- |",
    ...results.map(({ agent, id, status, detail }) => "| " + [agent, id, status, cell(detail)].join(" | ") + " |"), "",
  ].join("\n");
  await writeFile(join(artifacts, "summary.md"), report);
  if (values["summary-file"]) {
    const summary = resolve(values["summary-file"]);
    if (summary !== join(artifacts, "summary.md")) {
      await mkdir(dirname(summary), { recursive: true });
      await writeFile(summary, report, { flag: "a" });
    }
  }
  console.log("评测报告 " + artifacts);
  if (results.some(({ status }) => status === "FAIL" || (values["require-keys"] && status === "SKIPPED"))) process.exitCode = 1;
}

const interruption = new AbortController();
process.on("SIGINT", () => interruption.abort(new Error("评测收到 SIGINT，已清理夹具")));
process.on("SIGTERM", () => interruption.abort(new Error("评测收到 SIGTERM，已清理夹具")));
try {
  await main(interruption.signal);
} catch (error) {
  console.error(interruption.signal.aborted ? interruption.signal.reason.message : error);
  process.exitCode = 1;
}
