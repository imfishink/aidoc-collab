import { readFile, realpath, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import schema from "@aidoc-collab/shared/review-document.schema.json" with { type: "json" };
import { createInitialReviewFile, getReviewSidecarPath } from "@aidoc-collab/shared";
import type { ReviewDocumentFile, ReviewSubmissionRecord } from "@aidoc-collab/shared";

const validator = new Ajv2020().addSchema(schema, "review-document");
const validateReview = validator.compile<ReviewDocumentFile>({ $ref: "review-document" });
export const validateSubmissionRecord = validator.compile<ReviewSubmissionRecord>({
  $ref: "review-document#/$defs/submissionRecord",
});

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

export async function readLocalSnapshot(filePath: string) {
  const sidecarPath = getReviewSidecarPath(filePath);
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
  const review = parseReview(data, sidecarPath);
  return { markdown, review: { ...review, documentPath: filePath } };
}

export async function readLocalReview(filePath: string): Promise<ReviewDocumentFile> {
  const { review } = await readLocalSnapshot(filePath);
  return review;
}
