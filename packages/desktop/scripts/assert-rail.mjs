export async function assertRail(page, anchors, { exact = false } = {}) {
  await page.waitForFunction(({ anchors, exact }) => {
    const rail = document.querySelector(".reason-rail");
    if (!rail) return false;
    const cards = [...rail.querySelectorAll(":scope > .reason-card")];
    const positions = anchors.map(([target, selector]) => {
      const card = cards.find((node) => node.dataset.target === target);
      const anchor = document.querySelector(selector)?.getClientRects()[0];
      if (!card || !anchor) return null;
      return { ideal: anchor.top, ...card.getBoundingClientRect().toJSON() };
    });
    if (positions.some((position) => !position)) return false;
    let floor = rail.getBoundingClientRect().top;
    for (const { ideal, top, bottom } of positions.sort((left, right) => left.ideal - right.ideal)) {
      if (exact && ideal < floor - 1) return false;
      if (Math.abs(top - Math.max(ideal, floor)) > 1) return false;
      floor = bottom + 12;
    }
    const all = cards.map((card) => card.getBoundingClientRect()).sort((left, right) => left.top - right.top);
    return all.every((card, index) => card.bottom <= rail.getBoundingClientRect().bottom
      && (index === 0 || card.top >= all[index - 1].bottom + 11.5));
  }, { anchors, exact });
}
