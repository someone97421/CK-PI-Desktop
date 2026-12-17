import { describe, expect, it } from "vitest";
import { FILE_HOSTING_HOSTS, fileHostingWriteError, mergeFileHostingSettings, normalizeFileHostingSettings } from "./file-hosting.js";
import { exportPortableSettings, parsePortableSettings } from "./config-transfer-settings.js";

describe("公网文件托管配置", () => {
  it("旧开关和有效期继续生效，补齐推荐链", () => {
    expect(normalizeFileHostingSettings(undefined).enabled).toBe(false);
    const settings = normalizeFileHostingSettings({ litterbox: { enabled: true, expiration: "72h" } });
    expect(settings.enabled).toBe(true);
    expect(settings.litterbox.expiration).toBe("72h");
    expect(settings.hosts).toEqual(FILE_HOSTING_HOSTS.map(id => ({ id, enabled: true })));
    expect(normalizeFileHostingSettings({ enabled: false, litterbox: { enabled: true } }).enabled).toBe(false);
  });

  it("读取和导入旧六站配置时移除已下线站点，保留其余站点全部禁用的选择", () => {
    const hosts = ["tmpfiles", "imgbed", "uguu", "litterbox", "tflink"].map(id => ({ id, enabled: false }));
    const legacy = { enabled: true, hosts: [...hosts.slice(0, 2), { id: "storageto", enabled: true }, ...hosts.slice(2)] };
    const expected = [...hosts, { id: "uguume", enabled: false }, { id: "qurl", enabled: false }];
    expect(normalizeFileHostingSettings(legacy).hosts).toEqual(expected);
    expect(parsePortableSettings({ fileHosting: legacy }, "media").fileHosting).toEqual({ enabled: true, hosts: expected });
    expect(fileHostingWriteError(legacy)).not.toBeNull();
  });

  it("旧五站列表保留自定义顺序和开关，只在队尾补入两个新站", () => {
    const hosts = ["imgbed", "tmpfiles", "tflink", "litterbox", "uguu"].map(id => ({ id, enabled: id === "uguu" }));
    const expected = [...hosts, { id: "uguume", enabled: true }, { id: "qurl", enabled: true }];
    const settings = normalizeFileHostingSettings({ enabled: true, hosts });
    expect(settings.hosts).toEqual(expected);
    expect(fileHostingWriteError(settings)).toBeNull();
    expect(parsePortableSettings({ fileHosting: { hosts } }, "media").fileHosting).toEqual({ hosts: expected });
  });

  it("拒绝缺站、重复站点、非法开关和无效缓存时长", () => {
    const hosts = normalizeFileHostingSettings(undefined).hosts;
    for (const input of [
      { hosts: hosts.slice(1) }, { hosts: hosts.map(() => hosts[0]) },
      { hosts: [{ id: "unknown", enabled: true }, ...hosts.slice(1)] },
      { enabled: "true" }, { cacheHours: 0 }, { cacheHours: 1.5 }, { cacheHours: Infinity },
      { tflink: { userId: 1 } }, { imgbed: { dir: "", randomPath: "true" } },
    ]) expect(fileHostingWriteError(input)).not.toBeNull();
  });

  it("新配置导入导出保留顺序及参数，丢弃未知密钥字段", () => {
    const config = normalizeFileHostingSettings({ enabled: true });
    config.hosts.reverse();
    config.hosts[0].enabled = false;
    config.cacheHours = 2;
    config.tflink.userId = "user";
    config.imgbed = { dir: "media", randomPath: true };
    const exported = exportPortableSettings({ defaultMode: "agent", theme: "dark", enterToSend: true, onboardingDismissed: false, fileHosting: config }, "media");
    expect(parsePortableSettings(exported, "media").fileHosting).toEqual(config);
    const parsed = parsePortableSettings({ fileHosting: {
      ...config, tflink: { userId: "user", authToken: "example-only" },
      imgbed: { ...config.imgbed, token: "example-only" },
    } }, "media");
    expect(parsed.fileHosting).toEqual(config);
  });

  it("旧文件局部导入不覆盖现有顺序、缓存和有效期", () => {
    const current = normalizeFileHostingSettings({ enabled: true, cacheHours: 6, litterbox: { expiration: "12h" } });
    current.hosts.reverse();
    const merged = mergeFileHostingSettings(current, { litterbox: { enabled: false } });
    expect(merged).toEqual({ ...current, enabled: false, litterbox: { enabled: false, expiration: "12h" } });
  });
});
