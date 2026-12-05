"use strict";

// 主机密码只保存 scrypt 校验值；设备只保存随机令牌的 SHA-256，原文仅返回给登录设备。
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify, TextDecoder } = require("node:util");
const derive = promisify(crypto.scrypt);
const MAX_DEVICES = 16;
const DEFAULT_USERNAME = "admin";
const normalizeUsername = (value) => typeof value === "string" ? value.trim() : "";
const MAX_DEVICE_NAME_LENGTH = 64;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const tokenHash = (token) => crypto.createHash("sha256").update(String(token), "utf8").digest();
const newToken = () => crypto.randomBytes(32).toString("base64url");
const hashEquals = (a, b) => Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && crypto.timingSafeEqual(a, b);
function normalizeDeviceName(value) {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DEVICE_NAME_LENGTH) : "";
  return name ? { ok: true, name } : { ok: false, code: "INVALID_PARAMS", message: "请填写设备名称" };
}

function authFileError(code, message) {
  return Object.assign(new Error(message), { code });
}
function readAuthFile(file) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw authFileError("AUTH_FILE_UNREADABLE", `无法读取 ${file}（${error.code}）。请检查文件和读取权限，不要重置密码。`);
  }
  const resetCorrupt = () => {
    try { fs.unlinkSync(file); }
    catch (error) { throw authFileError("AUTH_FILE_RESET_FAILED", `远控认证文件损坏，但删除失败（${error.code}）：${file}。请检查文件权限。`); }
    console.warn("已删除损坏的远控认证文件，请重新设置访问账号和密码。");
    return null;
  };
  let saved;
  try { saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
    return resetCorrupt();
  }
  if (Number.isInteger(saved?.version) && saved.version !== 1) {
    throw authFileError("AUTH_FILE_VERSION", `当前插件不支持此认证文件版本。请保留 ${file}，使用兼容的插件版本打开。`);
  }
  const hex = (value, pattern) => typeof value === "string" && pattern.test(value);
  if (saved?.version !== 1 || !hex(saved.password?.salt, /^[a-f0-9]{32}$/) || !hex(saved.password.hash, /^[a-f0-9]{64}$/) || !Array.isArray(saved.devices)) return resetCorrupt();
  for (const item of saved.devices) {
    if (typeof item?.id !== "string" || !normalizeDeviceName(item.name).ok || !hex(item.tokenHash, /^[a-f0-9]{64}$/) || !Number.isFinite(item.expiresAt) || !Number.isFinite(item.createdAt) || !Number.isFinite(item.lastSeenAt)) return resetCorrupt();
  }
  return saved;
}

class DeviceStore {
  constructor({ file, maxDevices = MAX_DEVICES, now = Date.now } = {}) {
    this.file = file;
    this.maxDevices = maxDevices;
    this.now = now;
    this.devices = new Map();
    this.password = null;
    this.revision = 0;
    const saved = file && readAuthFile(file);
    if (saved) {
      this.password = saved.password;
      for (const item of saved.devices) {
        if (item.expiresAt > now()) this.devices.set(item.id, { ...item, tokenHash: Buffer.from(item.tokenHash, "hex") });
      }
    }
  }
  get passwordConfigured() { return !!this.password; }
  get username() { return this.password?.username ?? DEFAULT_USERNAME; }
  get size() { return this.devices.size; }
  persist() {
    if (!this.file || !this.password) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, password: this.password,
        devices: [...this.devices.values()].map((d) => ({ ...d, tokenHash: d.tokenHash.toString("hex") })) }), { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, this.file);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  async setPassword(password, username = this.username) {
    username = normalizeUsername(username);
    if (!username || Buffer.byteLength(username, "utf8") > 128 || /[\u0000-\u001f\u007f]/.test(username)) {
      throw Object.assign(new Error("账号不能为空，且不得包含控制字符或超过 128 字节"), { code: "INVALID_PARAMS" });
    }
    if (typeof password !== "string" || password.length < 8 || Buffer.byteLength(password, "utf8") > 256) {
      throw Object.assign(new Error("密码须为 8 个字符以上，且不超过 256 字节"), { code: "INVALID_PARAMS" });
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = (await derive(password, salt, 32)).toString("hex");
    const oldPassword = this.password, oldDevices = this.devices;
    this.password = { salt, hash, username };
    this.devices = new Map();
    try { this.persist(); }
    catch (error) { this.password = oldPassword; this.devices = oldDevices; throw error; }
    this.revision++;
    return [...oldDevices.keys()];
  }
  async verify(username, password) {
    const current = this.password;
    if (!current || typeof password !== "string" || Buffer.byteLength(password, "utf8") > 256) return false;
    const result = await derive(password, current.salt, 32);
    return current === this.password && normalizeUsername(username) === this.username && hashEquals(result, Buffer.from(current.hash, "hex"));
  }
  add({ name, userAgent, remoteAddress } = {}) {
    const normalized = normalizeDeviceName(name);
    if (!normalized.ok) return normalized;
    for (const [id, device] of this.devices) if (device.expiresAt <= this.now()) this.devices.delete(id);
    if (this.devices.size >= this.maxDevices) return { ok: false, code: "RATE_LIMITED", message: "已登录设备达到上限，请在电脑端移除旧设备" };
    const token = newToken();
    const device = { id: crypto.randomUUID(), name: normalized.name, tokenHash: tokenHash(token),
      createdAt: this.now(), lastSeenAt: this.now(), expiresAt: this.now() + SESSION_TTL_MS,
      userAgent: typeof userAgent === "string" ? userAgent.slice(0, 256) : "",
      remoteAddress: typeof remoteAddress === "string" ? remoteAddress : "" };
    this.devices.set(device.id, device);
    try { this.persist(); } catch (error) { this.devices.delete(device.id); throw error; }
    return { ok: true, device, token };
  }
  authorize(token) {
    if (typeof token !== "string" || !token || token.length > 256) return null;
    const candidate = tokenHash(token);
    let matched = null;
    for (const device of this.devices.values()) if (device.expiresAt > this.now() && hashEquals(device.tokenHash, candidate)) matched = device;
    if (matched && this.now() - matched.lastSeenAt > 30_000) {
      matched.lastSeenAt = this.now();
      this.persist();
    }
    return matched;
  }
  get(id) { const device = this.devices.get(String(id)); return device?.expiresAt > this.now() ? device : null; }
  list() {
    return [...this.devices.values()].filter((d) => d.expiresAt > this.now()).map((d) => ({
      deviceId: d.id, name: d.name, remoteAddress: d.remoteAddress,
      createdAt: new Date(d.createdAt).toISOString(), lastSeenAt: new Date(d.lastSeenAt).toISOString(), expiresAt: new Date(d.expiresAt).toISOString(),
    }));
  }
  revoke(id) {
    const previous = this.devices.get(String(id));
    if (!previous) return false;
    this.devices.delete(String(id));
    try { this.persist(); } catch (error) { this.devices.set(previous.id, previous); throw error; }
    return true;
  }
  revokeAll() {
    const previous = this.devices;
    this.devices = new Map();
    try { this.persist(); } catch (error) { this.devices = previous; throw error; }
    this.revision++;
    return previous.size;
  }
}
module.exports = { DeviceStore, DEFAULT_USERNAME, MAX_DEVICES, MAX_DEVICE_NAME_LENGTH, SESSION_TTL_MS, normalizeDeviceName, newToken, tokenHash, hashEquals };
