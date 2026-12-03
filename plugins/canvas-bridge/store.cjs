"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function addressOf(value) {
  const raw = String(value || "").trim();
  if (!raw) throw new Error("请输入画布主机地址");
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("请填写 HTTP 或 HTTPS 主机地址，包含端口，不包含账号或项目路径");
  }
  return url.origin;
}

class ConnectionStore {
  constructor(directory) {
    fs.mkdirSync(directory, { recursive: true });
    this.file = path.join(directory, "connections.json");
    this.value = { version: 1, profiles: [], sessions: {}, lastProfileId: null, tools: [] };
    if (fs.existsSync(this.file)) {
      const value = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (value.version !== 1 || !Array.isArray(value.profiles) || !value.sessions || !Array.isArray(value.tools)) {
        throw new Error("画布连接记录格式不受支持，请保留原文件后处理");
      }
      this.value = value;
    }
  }
  save() {
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.value, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
  resolve(input) {
    const previous = input.profileId ? this.value.profiles.find(item => item.id === input.profileId) : undefined;
    if (input.profileId && !previous) throw new Error("这条历史连接已不存在");
    const address = addressOf(input.address ?? previous?.address);
    const username = String(input.username ?? previous?.username ?? "").trim();
    const existing = previous?.address === address && previous.username === username
      ? previous : this.value.profiles.find(item => item.address === address && item.username === username);
    const kind = input.kind ?? previous?.kind ?? "auto";
    if (!["auto", "local", "nas"].includes(kind)) throw new Error("连接类型无效");
    return { id: existing?.id ?? randomUUID(), address, username, kind,
      password: input.password === undefined ? existing?.password ?? "" : String(input.password) };
  }
  connected(sessionId, profile, tools) {
    this.value.profiles = [profile, ...this.value.profiles.filter(item => item.id !== profile.id)];
    this.value.lastProfileId = profile.id;
    this.value.sessions[sessionId] = { profileId: profile.id, autoConnect: true };
    this.value.tools = tools;
    this.save();
  }
  disconnect(sessionId) {
    this.value.sessions[sessionId] = { ...this.value.sessions[sessionId], autoConnect: false };
    this.save();
  }
  resumeProfile(sessionId) {
    const session = this.value.sessions[sessionId];
    if (session?.autoConnect === false) return null;
    return session?.profileId ?? this.value.lastProfileId;
  }
  profiles() {
    return this.value.profiles.map(({ password, ...profile }) => ({ ...profile, hasPassword: Boolean(password) }));
  }
}
module.exports = { ConnectionStore, addressOf };
