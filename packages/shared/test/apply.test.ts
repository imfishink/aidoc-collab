import { deepEqual, equal, throws } from "node:assert/strict";
import { test } from "node:test";
import {
  applyAcceptedRevisions,
  createInitialReviewFile,
  createQuoteAnchor,
  getReviewSidecarPath,
  pushVersionSnapshot,
  summarizeHumanSubmission,
} from "../src/index.js";
import type { ReasonGroup, RevisionItem } from "../src/index.js";

const createdAt = "2026-12-13T12:00:00.000Z";

function revision(
  markdown: string,
  originalText: string,
  fields: Pick<RevisionItem, "id"> & Partial<RevisionItem>,
): RevisionItem {
  const start = markdown.indexOf(originalText);
  return {
    author: "human",
    kind: "edit",
    anchor: createQuoteAnchor(markdown, start, start + originalText.length),
    originalText,
    proposedText: "",
    status: "accepted",
    createdAt,
    ...fields,
  };
}

const reasonGroup: ReasonGroup = {
  id: "g1",
  label: "A",
  color: "orange",
  author: "human",
  title: "改成口语",
  reason: "原句念起来太拗口",
  createdAt,
};

test("伴生路径替换文件扩展名，保留目录、文件名里的点及中文", () => {
  equal(getReviewSidecarPath("/草稿.v2/文案.初稿.md"), "/草稿.v2/文案.初稿.review.json");
  equal(getReviewSidecarPath("口播.md"), "口播.review.json");
  equal(getReviewSidecarPath("草稿.v2/口播"), "草稿.v2/口播.review.json");
  equal(getReviewSidecarPath("C:\\草稿.v2\\口播.MD"), "C:\\草稿.v2\\口播.review.json");
  equal(getReviewSidecarPath("/文稿/.草稿"), "/文稿/.草稿.review.json");
});

test("混合修订只应用采纳的改删增，保留 Markdown 结构", () => {
  const markdown = "# 标题\n\n原句。删掉。这节。\n\n- 保留 **粗体**\n";
  const items = [
    revision(markdown, "这节。", { id: "insert", kind: "insert", originalText: "", proposedText: "补一句。" }),
    revision(markdown, "原句", { id: "edit", proposedText: "修改后的句子" }),
    revision(markdown, "删掉。", { id: "delete", kind: "delete", proposedText: "不参与删除" }),
    revision(markdown, "这节。", { id: "comment", kind: "comment", note: "再确认理由" }),
    revision(markdown, "标题", { id: "pending", status: "pending" }),
    revision(markdown, "粗体", { id: "rejected", status: "rejected" }),
    revision(markdown, "保留", { id: "stale", originalText: "另一份稿件的旧文" }),
    revision(markdown, "保留", { id: "missing", anchor: { exact: "无此句", prefix: "", suffix: "" } }),
  ];
  deepEqual(applyAcceptedRevisions(markdown, items), {
    markdown: "# 标题\n\n修改后的句子。这节。补一句。\n\n- 保留 **粗体**\n",
    appliedIds: ["insert", "edit", "delete"],
    skippedIds: ["comment", "pending", "rejected"],
    failedIds: ["stale", "missing"],
  });
});

test("重叠改动及其内部插入会失败，同一点的边界插入保留输入顺序", () => {
  const markdown = "甲乙丙丁";
  const point = (id: string, index: number, proposedText: string) => revision(markdown, "", {
    id,
    kind: "insert",
    anchor: createQuoteAnchor(markdown, index, index),
    proposedText,
  });
  const items = [
    revision(markdown, "甲乙", { id: "a", proposedText: "A" }),
    revision(markdown, "乙丙", { id: "b", proposedText: "B" }),
    point("inside", 2, "内"),
    revision(markdown, "丁", { id: "d", proposedText: "D" }),
    point("before1", 3, "前一"),
    point("before2", 3, "前二"),
    point("after", 4, "后"),
  ];
  deepEqual(applyAcceptedRevisions(markdown, items), {
    markdown: "甲乙丙前一前二D后",
    appliedIds: ["d", "before1", "before2", "after"],
    skippedIds: [],
    failedIds: ["a", "b", "inside"],
  });
});

test("空白漂移仍能应用修订，长度为零的改删不会被当作插入", () => {
  const original = "一行\n下一行";
  const editedOutsideApp = "一行\r\n  下一行";
  const items = [
    revision(original, original, { id: "fix", proposedText: "短句" }),
    revision(original, "", { id: "empty", kind: "delete" }),
  ];
  deepEqual(applyAcceptedRevisions(editedOutsideApp, items), {
    markdown: "短句",
    appliedIds: ["fix"],
    skippedIds: [],
    failedIds: ["empty"],
  });
});

test("版本从 v1 递增并保留快照，活动修改不串改历史或参数", () => {
  const base = createInitialReviewFile("/文稿.md", "原句");
  equal(base.currentVersionId, "v1");
  equal(base.versions[0]?.markdown, "原句");
  equal(base.updatedAt, base.versions[0]?.createdAt);

  const group: ReasonGroup = {
    ...reasonGroup,
    author: "ai",
    humanFeedback: { status: "accepted", message: "已采纳", refItemIds: ["old"] },
  };
  const item = revision("原句", "原句", { id: "edit-1", author: "ai", status: "pending", groupId: group.id });
  const second = pushVersionSnapshot(base, {
    author: "ai",
    markdown: "原句",
    summary: "第一轮建议",
    groups: [group],
    items: [item],
  });

  second.activeGroups[0]?.humanFeedback?.refItemIds?.push("another");
  if (second.activeItems[0]) second.activeItems[0].status = "accepted";
  group.humanFeedback?.refItemIds?.push("external");
  item.anchor.exact = "外部改写";
  deepEqual(second.versions[1]?.groups[0]?.humanFeedback?.refItemIds, ["old"]);
  equal(second.versions[1]?.items[0]?.status, "pending");
  equal(second.versions[1]?.items[0]?.anchor.exact, "原句");
  equal(second.activeItems[0]?.anchor.exact, "原句");
  equal(base.versions.length, 1);

  const third = pushVersionSnapshot({ ...second, currentVersionId: "v1" }, {
    author: "human",
    markdown: "定稿",
    summary: "第二轮定稿",
    groups: [],
    items: [],
  });
  equal(third.currentVersionId, "v3");
  deepEqual(third.versions.map(({ id, label, markdown }) => [id, label, markdown]), [
    ["v1", "v1", "原句"],
    ["v2", "v2", "原句"],
    ["v3", "v3", "定稿"],
  ]);
  deepEqual(third.activeItems, []);
});

test("提交摘要按理由保留人类改字和纯批注，并提供当前基准全文", () => {
  const markdown = "# 文稿\n\n原句。后半句。";
  const review = createInitialReviewFile("/文稿.md", markdown);
  const edit = revision(markdown, "原句", { id: "edit", groupId: "g1", proposedText: "短句" });
  const comment = revision(markdown, "后半句", {
    id: "comment",
    groupId: "g1",
    kind: "comment",
    status: "pending",
    note: "再顺一下语气",
  });
  const ungrouped = revision(markdown, "文稿", {
    id: "orphan",
    groupId: "missing-group",
    kind: "comment",
    note: "标题稍后再定",
  });
  review.activeGroups = [reasonGroup, { ...reasonGroup, id: "unused" }];
  review.activeItems = [
    edit,
    comment,
    ungrouped,
    { ...edit, id: "ai", author: "ai" },
    { ...edit, id: "rejected", status: "rejected" },
  ];
  deepEqual(summarizeHumanSubmission(review), {
    documentPath: "/文稿.md",
    versionId: "v1",
    markdown,
    groups: [{ group: reasonGroup, changes: [edit], comments: [comment] }],
    ungrouped: { changes: [], comments: [ungrouped] },
  });
  throws(() => summarizeHumanSubmission({ ...review, currentVersionId: "v99" }), /不存在的当前版本/);
});
