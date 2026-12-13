export async function selectText(page, text) {
  await page.locator(".article").evaluate((article, selection) => {
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = node.textContent.indexOf(selection);
      if (index < 0 || node.parentElement.closest(".revision-widget")) continue;
      article.focus();
      window.getSelection().setBaseAndExtent(node, index, node, index + selection.length);
      return;
    }
    throw new Error("找不到要划选的文字 " + selection);
  }, text);
  await page.getByRole("button", { name: "仅批注" }).waitFor();
}
