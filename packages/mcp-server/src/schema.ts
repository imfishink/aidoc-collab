import { isAbsolute } from "node:path";
import { z } from "zod";

const author = z.enum(["human", "ai"]);
const reasonGroup = z.strictObject({
  id: z.string(),
  label: z.string(),
  color: z.enum(["orange", "cyan", "violet", "amber", "emerald"]),
  author,
  title: z.string(),
  reason: z.string(),
  humanFeedback: z.strictObject({
    status: z.enum(["accepted", "modified", "rejected"]),
    message: z.string(),
    refItemIds: z.array(z.string()).optional(),
  }).optional(),
  createdAt: z.string(),
});

const revisionItem = z.strictObject({
  id: z.string(),
  groupId: z.string().optional(),
  author,
  kind: z.enum(["edit", "delete", "insert", "comment"]),
  anchor: z.strictObject({
    exact: z.string(),
    prefix: z.string(),
    suffix: z.string(),
    blockIndex: z.int().nonnegative().optional(),
  }),
  originalText: z.string(),
  proposedText: z.string(),
  note: z.string().optional(),
  status: z.enum(["pending", "accepted", "rejected"]),
  createdAt: z.string(),
});

const filePath = z.string().min(1).refine((path) => !path.includes("\0"), "文件路径不能包含空字符");
const timerMs = z.int().positive().max(2_147_483_647);

export const getReviewInput = z.object({ filePath });
export const openReviewInput = z.object({
  filePath: filePath.refine(isAbsolute, "请输入 Markdown 文件的绝对路径"),
  title: z.string().optional(),
  waitForUser: z.boolean().default(true),
  timeoutMs: timerMs.default(1_800_000),
  heartbeatMs: timerMs.default(15_000),
});

export const pushAiInput = z.object({
  filePath,
  groups: z.array(reasonGroup.extend({ author: z.literal("ai") })),
  items: z.array(revisionItem.extend({ author: z.literal("ai") })),
  summary: z.string().optional(),
}).refine(({ groups, items }) => {
  const groupIds = new Set(groups.map(({ id }) => id));
  const itemIds = new Set(items.map(({ id }) => id));
  return groupIds.size === groups.length && itemIds.size === items.length
    && items.every(({ groupId }) => groupId === undefined || groupIds.has(groupId));
}, {
  message: "原因分组和修订的编号须各自唯一，修订引用的分组须随本轮一并提供。",
});

const submissionItems = {
  changes: z.array(revisionItem),
  comments: z.array(revisionItem),
};

export const humanSubmittedEvent = z.object({
  type: z.literal("human_submitted"),
  filePath: z.string(),
  waitId: z.string(),
  note: z.string().optional(),
  submission: z.object({
    documentPath: z.string(),
    versionId: z.string(),
    markdown: z.string(),
    groups: z.array(z.object({ group: reasonGroup, ...submissionItems })),
    ungrouped: z.object(submissionItems),
  }),
});
