"use strict";

const { mkdir, readdir, rm, writeFile } = require("node:fs/promises");
const { join } = require("node:path");

// 目录名是每次新建订阅的 UUID，文件名是事件摘要。独占创建在首次投递前持久认领。
function createCompletionReceipts(getDataPath) {
  const root = async () => join(await getDataPath(), "mcp-completion-receipts");
  return {
    async claim(lease, eventId) {
      const dir = join(await root(), lease);
      await mkdir(dir, { recursive: true });
      try { await writeFile(join(dir, eventId), "", { flag: "wx" }); return true; }
      catch (error) { if (error.code === "EEXIST") return false; throw error; }
    },
    async prune(activeLeases) {
      const dir = await root();
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); }
      catch (error) { if (error.code === "ENOENT") return; throw error; }
      const keep = activeLeases();
      await Promise.all(entries.filter(entry => entry.isDirectory() && !keep.has(entry.name)).map(entry => rm(join(dir, entry.name), { recursive: true, force: true })));
    },
  };
}
module.exports = { createCompletionReceipts };
