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
const aiGroups = z.array(reasonGroup.extend({ author: z.literal("ai") }));
const aiItems = z.array(revisionItem.extend({ author: z.literal("ai") }));
const suggestionIds = {
  message: "原因分组和修订的编号须各自唯一，修订引用的分组须随本轮一并提供。",
};

export const getReviewInput = z.object({ filePath });
export const getSubmissionInput = z.object({
  filePath,
  submissionId: z.string().min(1).optional(),
  roundId: z.string().min(1).optional(),
});
export const startReviewInput = z.object({
  filePath,
  title: z.string().optional(),
  t3ThreadId: z.string().optional().describe("当前 T3 会话的 threadId，由受信任的本机桌面桥接绑定。"),
  t3ThreadTitle: z.string().optional().describe("当前 T3 会话标题，随绑定记录保存。"),
  requestId: z.string().min(1).optional(),
  groups: aiGroups.optional(),
  items: aiItems.optional(),
  summary: z.string().optional(),
  waitForUser: z.boolean().default(false),
  timeoutMs: timerMs.optional().describe("等待人工提交的时限，单位为毫秒。"),
  heartbeatMs: timerMs.optional().describe("等待人工提交时的进度更新间隔，单位为毫秒。"),
}).refine(validSuggestionIds, suggestionIds);

function validSuggestionIds(
  { groups = [], items = [] }: { groups?: z.infer<typeof aiGroups> | undefined; items?: z.infer<typeof aiItems> | undefined },
) {
  const groupIds = new Set(groups.map(({ id }) => id));
  const itemIds = new Set(items.map(({ id }) => id));
  return groupIds.size === groups.length && itemIds.size === items.length
    && items.every(({ groupId }) => groupId === undefined || groupIds.has(groupId));
}

const submissionItems = {
  changes: z.array(revisionItem),
  comments: z.array(revisionItem),
};

const rejectedSuggestionFeedback = z.strictObject({
  id: z.string(),
  itemId: z.string(),
  groupId: z.string().optional(),
  groupTitle: z.string().optional(),
  originalText: z.string(),
  proposedText: z.string(),
  reason: z.string(),
  rejectedAt: z.string(),
});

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
    rejectedSuggestions: z.array(rejectedSuggestionFeedback).optional(),
  }),
});
