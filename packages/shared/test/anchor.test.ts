import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";
import { createQuoteAnchor, resolveQuoteAnchor } from "../src/index.js";

test("按 UTF-16 索引截取引文与上下文，并定位移动后的唯一引文", () => {
  const markdown = "甲🎬乙丙丁";
  const start = markdown.indexOf("🎬");
  const anchor = createQuoteAnchor(markdown, start, start + "🎬".length, 1);
  deepEqual(anchor, { exact: "🎬", prefix: "甲", suffix: "乙" });
  deepEqual(resolveQuoteAnchor("新增" + markdown, anchor), { start: 3, end: 5, confidence: 1 });
  throws(() => createQuoteAnchor(markdown, 3, 2), RangeError);
  throws(() => createQuoteAnchor(markdown, 1, 2, -1), RangeError);
});

test("同一句在两处出现时结合两侧上下文定位，各侧单独都有重复", () => {
  const markdown = "甲：删掉。左\n甲：删掉。右\n乙：删掉。右";
  const start = markdown.indexOf("删掉", markdown.indexOf("\n"));
  const anchor = createQuoteAnchor(markdown, start, start + 2, 2);
  const moved = "插入一段\n" + markdown;
  const range = resolveQuoteAnchor(moved, anchor);
  equal(range?.start, start + "插入一段\n".length);
  equal(range?.end, start + "插入一段\n".length + 2);
});

test("附近文字有小改动时仍能用上下文相似度区分重复引文", () => {
  const anchor = { exact: "旧句", prefix: "我们刚录完片，", suffix: "读出来很自然。" };
  const markdown = "我们刚剪完片，旧句听起来太书面。\n我们刚录完片。旧句读出来很流畅。";
  const range = resolveQuoteAnchor(markdown, anchor);
  equal(range?.start, markdown.lastIndexOf(anchor.exact));
  ok(range && range.confidence > 0 && range.confidence < 1);
});

test("重复引文在上下文空白改变后仍能定位", () => {
  const anchor = { exact: "旧句", prefix: "甲 乙 丙 ", suffix: " 丁 戊 己" };
  const markdown = "甲 乙 甲 旧句 丁 戊 甲\n甲\t\t乙\t\t丙 旧句 丁\t\t戊\t\t己";
  const range = resolveQuoteAnchor(markdown, anchor);
  equal(range?.start, markdown.lastIndexOf(anchor.exact));
});

test("容忍制表符、连续空格与 CRLF，返回实际引文的原文索引", () => {
  const anchor = { exact: "第一行\n第二行 末尾", prefix: "前", suffix: "后" };
  const actual = "第一行\r\n\t第二行   末尾";
  const markdown = "前" + actual + "后";
  const result = resolveQuoteAnchor(markdown, anchor);
  ok(result && result.confidence > 0 && result.confidence < 1);
  equal(markdown.slice(result.start, result.end), actual);
});

test("重复、失效或空上下文无法安全定位时返回 null", () => {
  const markdown = "甲旧乙 甲旧乙";
  equal(resolveQuoteAnchor(markdown, { exact: "旧", prefix: "甲", suffix: "乙" }), null);
  equal(resolveQuoteAnchor(markdown, { exact: "旧", prefix: "", suffix: "" }), null);
  equal(resolveQuoteAnchor(markdown, { exact: "丢失", prefix: "甲", suffix: "乙" }), null);
  equal(resolveQuoteAnchor(markdown, createQuoteAnchor("", 0, 0)), null);
});

test("点锚支持空文档、段中、文首与文末插入", () => {
  deepEqual(resolveQuoteAnchor("", createQuoteAnchor("", 0, 0)), { start: 0, end: 0, confidence: 1 });
  const markdown = "开头\n结尾";
  for (const point of [0, 2, markdown.length]) {
    const result = resolveQuoteAnchor(markdown, createQuoteAnchor(markdown, point, point));
    equal(result?.start, point);
    equal(result?.end, point);
  }
});
