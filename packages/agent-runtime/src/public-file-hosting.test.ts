import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetch, Response } from "undici";
import { normalizeFileHostingSettings, type FileHostingHostId } from "@pi-desktop/shared";
import { clearFileHostingCache, configureFileHostingSecrets, testFileHosting, uploadToPublicFileHosting } from "./public-file-hosting.js";

vi.mock("undici", async (original) => ({ ...await original<typeof import("undici")>(), fetch: vi.fn() }));
const request = vi.mocked(fetch);
const load = vi.fn(async () => new Blob(["sample"], { type: "video/mp4" }));
const settings = (...ids: FileHostingHostId[]) => {
  const config = normalizeFileHostingSettings({ enabled: true });
  if (ids.length) config.hosts = config.hosts.map(host => ({ ...host, enabled: ids.includes(host.id) }));
  return config;
};
const json = (value: unknown) => new Response(JSON.stringify(value));
const upload = (config = settings(), signal?: AbortSignal) => uploadToPublicFileHosting("content-hash", load, "video.mp4", "video/mp4", 6, config, signal);

beforeEach(() => {
  request.mockReset();
  load.mockClear();
  configureFileHostingSecrets(async () => null);
});
afterEach(() => vi.restoreAllMocks());

describe("公网文件托管回退", () => {
  it("前站失败再试下一站，成功停止且文件只读取一次", async () => {
    request.mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(new Response("https://litter.catbox.moe/video.mp4"));
    expect((await upload()).url).toBe("https://litter.catbox.moe/video.mp4");
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "https://tmpfile.link/api/upload", "https://litterbox.catbox.moe/resources/internals/api.php",
    ]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("遵守排序和禁用，总开关关闭时不读取文件或请求网络", async () => {
    const config = settings("tflink", "uguu");
    config.hosts.reverse();
    request.mockResolvedValueOnce(json({ files: [{ url: "https://files.example.com/video.mp4" }] }));
    await upload(config);
    expect(request.mock.calls[0][0]).toBe("https://uguu.se/upload");
    request.mockClear();
    load.mockClear();
    await expect(upload({ ...config, enabled: false })).rejects.toThrow("尚未开启");
    expect(request).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("用户取消立即结束，不继续回退", async () => {
    const controller = new AbortController();
    request.mockImplementationOnce(async () => {
      controller.abort(new Error("用户停止"));
      throw controller.signal.reason;
    });
    await expect(upload(settings(), controller.signal)).rejects.toThrow("用户停止");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("单站超时继续回退，所有失败保留各站原因", async () => {
    const timedOut = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timedOut.signal);
    request.mockImplementationOnce(async () => {
      timedOut.abort();
      throw new Error("request aborted");
    }).mockResolvedValueOnce(new Response("failed", { status: 503 }));
    await expect(upload(settings("tflink", "litterbox"))).rejects.toThrow(/tfLink：上传超时.*Litterbox：上传失败（HTTP 503）/);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("tmpfiles 从下载页提取匹配的签名直链", async () => {
    request.mockResolvedValueOnce(json({ status: "success", data: { url: "https://tmpfiles.org/abc/video.mp4" } }))
      .mockResolvedValueOnce(new Response('<a class="download" href="/dl/123.signature/abc/video.mp4">Download</a>'));
    expect((await upload(settings("tmpfiles"))).url).toBe("https://tmpfiles.org/dl/123.signature/abc/video.mp4");
  });

  it("缓存受站点有效期限制，清缓存后重新上传", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    request.mockImplementation(async () => json({ files: [{ url: "https://files.example.com/video.mp4" }] }));
    const config = settings("uguu");
    const result = await upload(config);
    expect(result.expiresAt).toBe(now + 3 * 3_600_000);
    await upload(config);
    expect(request).toHaveBeenCalledTimes(1);
    now += 3 * 3_600_000;
    await upload(config);
    clearFileHostingCache();
    await upload(config);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("清缓存后不接受先前在途上传回填", async () => {
    request.mockImplementationOnce(async () => {
      clearFileHostingCache();
      return new Response("https://litter.catbox.moe/video.mp4");
    }).mockResolvedValueOnce(new Response("https://litter.catbox.moe/video2.mp4"));
    await upload(settings("litterbox"));
    expect((await upload(settings("litterbox"))).url).toBe("https://litter.catbox.moe/video2.mp4");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("凭据轮换后不复用旧账号缓存，认证只发送给本站", async () => {
    let token = "example-token-a";
    configureFileHostingSecrets(async () => token);
    const config = settings("tflink");
    config.tflink.userId = "example-user";
    request.mockImplementation(async () => json({ downloadLink: "https://files.example.com/video.mp4" }));
    await upload(config);
    await upload(config);
    expect(request).toHaveBeenCalledTimes(1);
    token = "example-token-b";
    await upload(config);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]?.headers).toEqual({ "X-User-Id": "example-user", "X-Auth-Token": token });
  });

  it("单站测试不回退且区分上传成功与清理失败", async () => {
    request.mockResolvedValueOnce(json({ url: "https://storage.to/Abc123456" }))
      .mockResolvedValueOnce(new Response("failed", { status: 503 }));
    expect(await testFileHosting({ hostId: "storageto", settings: settings() }))
      .toMatchObject({ ok: true, cleanup: "failed" });
    expect(request.mock.calls[1][1]?.method).toBe("DELETE");
    request.mockReset().mockRejectedValue(new Error("offline"));
    expect(await testFileHosting({ hostId: "tflink", settings: settings() })).toMatchObject({ ok: false });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
