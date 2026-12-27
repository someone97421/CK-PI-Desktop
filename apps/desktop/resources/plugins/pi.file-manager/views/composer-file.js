// 文件树菜单不提供扩展点。复用原菜单项的样式、键盘导航和关闭逻辑，避免改动打包产物。
document.addEventListener("contextmenu", (event) => {
  const row = event.target.closest('[role="treeitem"][data-path]:enabled:not([aria-expanded])');
  const bridge = window.pluginBridge;
  if (!row || !(bridge?.startComposerFileDrag || bridge?.capabilities?.remoteFiles)) return;
  const path = row.dataset.path;
  // 会话目录不会写入项目根偏好，不能把相对路径交给上次选中的项目根解析。
  const rootName = document.querySelector("button.fm-rootchip .fm-rootchip-name")?.textContent;
  const sessionRoot = rootName === "会话目录" || rootName === "Session folder";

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
        const payload = { path };
        if (sessionRoot) {
          const { root } = await bridge.invoke("fm.workspace", {});
          if (!root?.sessionDirectory || !row.isConnected) throw new Error(zh ? "会话目录已变更" : "Session folder changed");
          payload.sessionDirectory = root.sessionDirectory;
        }
        const result = await bridge.invoke("fm.composerFile", payload);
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
