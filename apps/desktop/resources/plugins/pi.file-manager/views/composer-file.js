// pi.4 的文件树菜单不提供扩展点。复用原菜单项的样式、键盘导航和关闭逻辑，避免改动打包产物。
document.addEventListener("contextmenu", (event) => {
  const row = event.target.closest('[role="treeitem"][data-path]:enabled:not([aria-expanded])');
  const bridge = window.pluginBridge;
  if (!row || !bridge?.startComposerFileDrag) return;
  const path = row.dataset.path;

  requestAnimationFrame(() => {
    const menu = document.querySelector('[data-menu-surface=""]');
    // 只读菜单没有「在文件夹中显示」。
    const reveal = [...menu?.querySelectorAll('button[data-item]') ?? []].find(
      (item) => ["在文件夹中显示", "Show in folder"].includes(item.textContent),
    );
    if (!reveal) return;
    const zh = reveal.textContent === "在文件夹中显示";
    const button = reveal.cloneNode(true);
    button.lastElementChild.textContent = zh ? "插入到对话" : "Insert into chat";
    button.onclick = async () => {
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      try {
        const result = await bridge.invoke("fm.composerFile", { path });
        if (!result.ok) throw new Error(result.message);
      } catch (error) {
        await bridge.invoke("ui.showToast", {
          level: "error",
          message: (zh ? "无法插入文件：" : "Could not insert file: ") + error.message,
        });
      }
    };
    reveal.after(button);
    const overflow = menu.getBoundingClientRect().bottom - window.innerHeight;
    if (overflow > 0) menu.style.top = `${Math.max(0, menu.offsetTop - overflow)}px`;
  });
}, true);
