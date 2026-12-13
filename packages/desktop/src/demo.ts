import { createInitialReviewFile, createQuoteAnchor, pushVersionSnapshot } from "@aidoc-collab/shared";
import type { ReasonGroup, RevisionItem } from "@aidoc-collab/shared";
import type { DesktopSession } from "../electron/api";

const demoMarkdown = `# 为什么 AI 写稿总有一股味

写完口播初稿后，很多人第一反应是直接让 AI 润色。众所周知，这款工具在效率提升方面表现卓越。但改完读一遍，总觉得不像人说的话。

## 一、真正的问题出在节奏和措辞

观众刷到视频的前十秒，根本没耐心听铺垫。接下来让我们一起深入探讨一下具体细节。直接把核心结论抛出来，大家反而愿意往下看。

所以改稿时别只盯着错别字，更要听一遍顺不顺耳。总而言之，这是一个里程碑式的变革。把书面套话清干净，稿子马上就活了。

## 二、把稿子念出来，再动笔

念到哪里卡住，就回头看那一小段。想象对面坐着一位朋友，再想想你会怎么把这件事讲给他听。

> 好的口播读起来像聊天。说到重点，停一下，给听的人一点反应时间。

- 先说结论，给听众一个继续听的理由。
- 一句话只讲清一件事，该停的地方就停。
- 用具体的动作和画面，替换空泛的评价。

## 三、最后留一点自己的声音

把稿子放一会儿再回来读。遇到平时根本不会说的词，就换掉。偶尔留一点口头禅，听众往往会从这些小地方记住你。
`;

const stamp = "2026-12-13T09:00:00.000Z";
const fileName = "口播稿_初稿.md";
const demoPath = "/演示/" + fileName;

function item(id: string, groupId: string | undefined, author: RevisionItem["author"], kind: RevisionItem["kind"], originalText: string, proposedText = ""): RevisionItem {
  const start = demoMarkdown.indexOf(originalText);
  return {
    id, ...(groupId ? { groupId } : {}), author, kind,
    anchor: createQuoteAnchor(demoMarkdown, start, start + originalText.length),
    originalText, proposedText, status: "pending", createdAt: stamp,
  };
}

export function demoSession(mode: "ai" | "human"): DesktopSession {
  const initial = createInitialReviewFile(demoPath, demoMarkdown);
  if (mode === "human") {
    const rejected = item("ai-3", "A", "ai", "edit", "总而言之，这是一个里程碑式的变革。", "说到底，这次改动确实省事。");
    const archived = pushVersionSnapshot(initial, {
      author: "ai", summary: "AI 建议", markdown: demoMarkdown,
      groups: [{ id: "A", label: "A", color: "orange", author: "ai", title: "去 AI 味，改成口语", reason: "换成口播表达。", createdAt: stamp }],
      items: [{ ...rejected, status: "rejected" }],
    });
    const items = [
      { ...item("human-1", undefined, "human", "edit", "众所周知，这款工具在效率提升方面表现卓越。", "说白了，这工具用起来是真的快。"),
        note: "改成录口播时自然会说的句子。" },
      { ...item("human-2", undefined, "human", "comment", "好的口播读起来像聊天。"),
        note: "这里可以补一个和朋友说话的例子。" },
    ];
    return { review: {
      ...pushVersionSnapshot(archived, { author: "human", summary: "拒绝 1 处修订", markdown: demoMarkdown, groups: [], items: [] }),
      activeItems: items,
      pendingRejections: [{
        id: "demo-rejection", itemId: rejected.id, groupId: "A", groupTitle: "去 AI 味，改成口语",
        originalText: rejected.originalText, proposedText: rejected.proposedText,
        reason: "这段讲的是说话节奏，改成省事会偏离重点。", rejectedAt: stamp,
      }],
    }, waitId: "human-demo" };
  }

  const groups: ReasonGroup[] = [
    {
      id: "A", label: "A", color: "orange", author: "ai", title: "去 AI 味，改成口语",
      reason: "把两处书面说法换成录口播时会自然说出口的话。",
      humanFeedback: { status: "accepted", message: "已采纳你的建议，并改掉全文另一处 AI 腔" },
      createdAt: stamp,
    },
    {
      id: "B", label: "B", color: "cyan", author: "ai", title: "删多余过渡句",
      reason: "上下文衔接已够紧凑，删去空话更利落。",
      createdAt: stamp,
    },
  ];
  const items = [
    item("ai-1", "A", "ai", "edit", "众所周知，这款工具在效率提升方面表现卓越。", "说白了，这工具用起来是真的快。"),
    item("ai-2", "B", "ai", "delete", "想象对面坐着一位朋友，再想想你会怎么把这件事讲给他听。"),
    item("ai-3", "A", "ai", "edit", "总而言之，这是一个里程碑式的变革。", "说到底，这次改动确实省事。"),
  ];
  return {
    review: pushVersionSnapshot(initial, {
      author: "ai", markdown: demoMarkdown, summary: "AI 建议", groups, items,
    }),
    waitId: "ai-demo",
  };
}
