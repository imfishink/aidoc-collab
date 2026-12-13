import { useLayoutEffect } from "react";
import type { RefObject } from "react";

export function placeCards(cards: { target: string; anchorTop: number | undefined; height: number }[]) {
  const gap = 12;
  let nextTop = 0;
  return [...cards].sort((left, right) => (left.anchorTop ?? Infinity) - (right.anchorTop ?? Infinity))
    .map(({ target, anchorTop, height }) => {
      const top = Math.max(anchorTop ?? nextTop, nextTop);
      nextTop = top + height + gap;
      return { target, top, bottom: top + height };
    });
}

export function useAnchoredCards(workspaceRef: RefObject<HTMLDivElement | null>, railRef: RefObject<HTMLDivElement | null>, documentPath?: string) {
  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    const rail = railRef.current;
    const editor = workspace?.querySelector(".editor-shell > :first-child");
    const header = rail?.previousElementSibling;
    if (!editor || !rail || !header) return;

    let frame = 0;
    const observedCards = new Set<HTMLElement>();
    const resize = new ResizeObserver(() => {
      // 高度变化在同一帧写回位移，展开中的卡片不会覆盖下一张。
      cancelAnimationFrame(frame);
      layout();
    });
    function schedule() {
      if (!frame) frame = requestAnimationFrame(layout);
    }
    const layout = () => {
      frame = 0;
      const cards = new Map([...rail.querySelectorAll<HTMLElement>(":scope > [data-target]")]
        .map((card) => [card.dataset.target!, card]));
      const cardNodes = new Set(cards.values());
      for (const card of observedCards) {
        if (cardNodes.has(card)) continue;
        resize.unobserve(card);
        observedCards.delete(card);
      }
      for (const card of cardNodes) {
        if (observedCards.has(card)) continue;
        resize.observe(card);
        observedCards.add(card);
      }

      const origin = rail.getBoundingClientRect().top;
      const anchors = new Map<string, { target: string; top: number; fallback: boolean }>();
      for (const element of editor.querySelectorAll<HTMLElement>("[data-target][data-revision]")) {
        const fallback = element.classList.contains("revision-widget") && !element.querySelector(".revision");
        const fragment = element.querySelector(".revision") ?? element;
        const rect = fragment.getClientRects()[0];
        const { revision, target } = element.dataset;
        if (!rect?.height || !revision || !target) continue;
        const previous = anchors.get(revision);
        if (!previous || (previous.fallback && !fallback) || (previous.fallback === fallback && rect.top < previous.top)) {
          anchors.set(revision, { target, top: rect.top, fallback });
        }
      }
      const tops = new Map<string, number>();
      for (const { target, top } of anchors.values()) {
        tops.set(target, Math.min(top - origin, tops.get(target) ?? Infinity));
      }
      // 同一行的卡片沿正文顺序排列，未定位的卡片排在末尾。
      const order = new Set([...tops.keys(), ...cards.keys()]);
      const positions = placeCards([...order].flatMap((target) => {
        const card = cards.get(target);
        return card ? [{ target, anchorTop: tops.get(target), height: card.getBoundingClientRect().height }] : [];
      }));
      for (const { target, top } of positions) {
        const card = cards.get(target)!;
        const value = top + "px";
        if (card.style.top !== value) card.style.top = value;
      }
      const last = positions.at(-1);
      rail.style.minHeight = last ? last.bottom + 20 + "px" : "";
    };
    resize.observe(editor);
    resize.observe(header);
    const content = new MutationObserver(schedule);
    content.observe(editor, { childList: true, characterData: true, subtree: true });
    content.observe(rail, { childList: true });
    window.addEventListener("resize", schedule);
    layout();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      content.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [workspaceRef, railRef, documentPath]);
}
