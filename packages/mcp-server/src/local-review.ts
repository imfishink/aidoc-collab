import { randomUUID } from "node:crypto";
import { open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import lockfile from "proper-lockfile";
import schema from "@aidoc-collab/shared/review-document.schema.json" with { type: "json" };
import {
  createInitialReviewFile,
  getReviewSidecarPath,
  pushVersionSnapshot,
} from "@aidoc-collab/shared";
import type { BridgePushAiRequest, ReviewDocumentFile } from "@aidoc-collab/shared";

const validateReview = new Ajv2020().compile<ReviewDocumentFile>(schema);

export async function resolveMarkdownPath(filePath: string): Promise<string> {
  if (extname(filePath).toLowerCase() !== ".md") throw new Error("请选择 .md 文件。");
  const path = await realpath(resolve(filePath));
  if (extname(path).toLowerCase() !== ".md" || !(await stat(path)).isFile()) {
    throw new Error("请选择本地 Markdown 文件。");
  }
  return path;
}

export function parseReview(value: unknown, source: string): ReviewDocumentFile {
  if (!validateReview(value)) {
    const problem = validateReview.errors?.[0];
    throw new Error(`${source}的审阅数据格式无效（${problem?.instancePath || "/"} ${problem?.message ?? ""}）。`);
  }
  if (!value.versions.some((version) => version.id === value.currentVersionId)) {
    throw new Error(`${source}的审阅数据缺少当前版本 ${value.currentVersionId}。`);
  }
  return value;
}

async function readReview(filePath: string, sidecarPath: string) {
  const markdown = await readFile(filePath, "utf8");
  const raw = await readFile(sidecarPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return { markdown, review: createInitialReviewFile(filePath, markdown) };

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`审阅伴生文件不是有效的 JSON，请检查 ${sidecarPath}。`);
  }
  return { markdown, review: parseReview(data, sidecarPath) };
}

export async function readLocalReview(filePath: string): Promise<ReviewDocumentFile> {
  const { review } = await readReview(filePath, getReviewSidecarPath(filePath));
  return { ...review, documentPath: filePath };
}

export async function pushLocalSuggestions(request: BridgePushAiRequest, signal: AbortSignal) {
  const { filePath, groups, items, summary } = request;
  const sidecarPath = getReviewSidecarPath(filePath);
  signal.throwIfAborted();
  const release = await lockfile.lock(sidecarPath, {
    realpath: false,
    retries: { retries: 10, minTimeout: 30, maxTimeout: 150 },
  });
  try {
    const { review, markdown } = await readReview(filePath, sidecarPath);
    // 桌面端只把草稿写到活动区，开始下一轮前须把它归档到当前版本。
    const previous = {
      ...review,
      documentPath: filePath,
      versions: review.versions.map((version) => version.id === review.currentVersionId
        ? { ...version, groups: review.activeGroups, items: review.activeItems }
        : version),
    };
    const next = pushVersionSnapshot(previous, {
      author: "ai",
      markdown,
      summary: summary ?? "AI 修订建议",
      groups,
      items,
    });
    signal.throwIfAborted();

    const temporaryPath = `${sidecarPath}.${randomUUID()}.tmp`;
    const mode = await stat(sidecarPath).then(
      (file) => file.mode & 0o777,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return 0o600;
      },
    );
    const temporary = await open(temporaryPath, "wx", mode);
    try {
      try {
        await temporary.writeFile(JSON.stringify(next, null, 2) + "\n", "utf8");
        await temporary.sync();
      } finally {
        await temporary.close();
      }
      signal.throwIfAborted();
      await rename(temporaryPath, sidecarPath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
    return next;
  } finally {
    await release();
  }
}
