import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuoteAnchor } from "@aidoc-collab/shared";
import { placeCards } from "../src/anchored-cards.ts";
import { humanWorking, individualHumanItems } from "../src/revisions.ts";

test("移除改字、删字、插入各自只撤销该处，批注与其他修订仍映射原文", () => {
  const base = "开场。删这里。改这里。留作批注。收尾。";
  function item(id, kind, text, proposedText) {
    const start = base.indexOf(text);
    return { id, kind, originalText: text, proposedText, anchor: createQuoteAnchor(base, start, start + text.length) };
  }
  const changes = [
    item("insert", "insert", "", "导语。"),
    item("delete", "delete", "删这里。", ""),
    item("edit", "edit", "改这里。", "换成更长的一句。"),
  ];
  const commentStart = base.indexOf("留作批注。");
  const comment = { start: commentStart, end: commentStart + "留作批注。".length };
  const expected = [
    "开场。换成更长的一句。留作批注。收尾。",
    "导语。开场。删这里。换成更长的一句。留作批注。收尾。",
    "导语。开场。改这里。留作批注。收尾。",
  ];
  for (const [index, removed] of changes.entries()) {
    const working = humanWorking(base, changes.filter(({ id }) => id !== removed.id));
    assert.equal(working.markdown, expected[index]);
    assert.equal(working.ranges.has(removed.id), false);
    const projected = working.toWorking(comment);
    assert.equal(working.markdown.slice(projected.start, projected.end), "留作批注。");
    assert.deepEqual(working.toBase(projected), comment);
  }
});

test("草稿批注的边界依据原始修订定位，排除相邻插入的文字", () => {
  const base = "甲甲甲";
  const working = humanWorking(base, [{
    id: "insert", kind: "insert", anchor: createQuoteAnchor(base, 1, 1), proposedText: "甲",
  }]);
  assert.equal(working.markdown, "甲甲甲甲");
  assert.deepEqual(working.toWorking({ start: 0, end: 1 }), { start: 0, end: 1 });
  assert.deepEqual(working.toWorking({ start: 1, end: 2 }), { start: 2, end: 3 });
});

test("旧人工分组逐条带出共用理由，并保留已有单条理由", () => {
  const legacy = [{ id: "edit", groupId: "old", note: "单条理由" }, { id: "comment", groupId: "old" }];
  assert.deepEqual(individualHumanItems(legacy, [{ id: "old", author: "human", reason: "共用理由" }]), [
    { id: "edit", note: "单条理由\n共用理由" }, { id: "comment", note: "共用理由" },
  ]);
  assert.equal(legacy[0].groupId, "old");
});

test("卡片依锚点排序、碰撞留 12px、无锚点卡片排在末尾", () => {
  assert.deepEqual(placeCards([
    { target: "unlocated", height: 30 },
    { target: "following", anchorTop: 70, height: 30 },
    { target: "first", anchorTop: 20, height: 70 },
    { target: "far", anchorTop: 160, height: 40 },
  ]), [
    { target: "first", top: 20, bottom: 90 },
    { target: "following", top: 102, bottom: 132 },
    { target: "far", top: 160, bottom: 200 },
    { target: "unlocated", top: 212, bottom: 242 },
  ]);
});
