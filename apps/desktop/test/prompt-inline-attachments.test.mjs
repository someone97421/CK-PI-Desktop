import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { appendPromptFallbackPaths, preparePromptAttachments } from "../electron/main/prompt-attachments.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9z8AAAAASUVORK5CYII=",
  "base64",
);
const sessionId = "inline-placement";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-inline-attachments-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const pasted = join(data, "scratch", sessionId, "pasted");
  await mkdir(pasted, { recursive: true });
  const path = join(pasted, "pasted-a.png");
  await writeFile(path, png);
  return { data, path };
}

test("@ 相对路径视频通过项目目录别名解析并保留原生媒体", async (t) => {
  const { data } = await fixture(t);
  const project = join(dirname(data), "项目 文件");
  const alias = join(dirname(data), "映射目录");
  await mkdir(project);
  await symlink(project, alias, "junction");
  const name = "recording-1.mp4";
  await writeFile(join(project, name), "video");
  const [prepared] = await preparePromptAttachments(data, sessionId, alias,
    [{ kind: "file", path: name, name }], false, { supportsVideo: true }, `分析 @${name}`);
  assert.equal(prepared.message.inlinePath, `@${name}`);
  assert.equal(prepared.mediaRef.mimeType, "video/mp4");
  assert.equal(await readFile(join(data, prepared.mediaRef.ref), "utf8"), "video");
});

test("Windows 映射盘和 UNC 项目用相同的系统路径格式解析根目录和 @ 视频", { skip: process.platform !== "win32" }, async (t) => {
  const { data } = await fixture(t);
  const project = join(dirname(data), "共享 目录");
  const name = "recording-1.mp4";
  await mkdir(project);
  await writeFile(join(project, name), "video");
  const roots = ["Y:/共享 目录", "//nas/share/共享 目录", "//?/UNC/nas/share/共享 目录"];
  // 模拟系统把盘符和两种 UNC 别名解析到同一目录，不依赖测试机挂载 NAS。
  const aliases = new Map();
  for (const root of roots) {
    const native = root.replaceAll("/", "\\");
    aliases.set(native, project);
    aliases.set(join(native, name), join(project, name));
  }
  const original = fs.realpath;
  t.mock.method(fs, "realpath", async path => {
    if (path.startsWith(data)) return original(path);
    assert.ok(aliases.has(path), `未规范化的路径：${path}`);
    return aliases.get(path);
  });
  for (const root of roots) {
    const [prepared] = await preparePromptAttachments(data, sessionId, root,
      [{ kind: "file", path: name, name }], false, { supportsVideo: true }, `@${name}`);
    assert.equal(prepared.mediaRef.mimeType, "video/mp4");
  }
});

test("@ 文件缺失、网络中断和目录访问失败不误报越界，真实越界仍拒绝", async (t) => {
  const { data } = await fixture(t);
  const project = join(dirname(data), "project");
  const name = "clip.mp4";
  await mkdir(project);
  const prepare = (path) => preparePromptAttachments(data, sessionId, project, [{ kind: "file", name, path }], false);
  await assert.rejects(prepare(name), { errorCode: "FILE_NOT_FOUND", message: /ENOENT/ });
  await writeFile(join(dirname(project), name), "outside");
  await assert.rejects(prepare(`../${name}`), { errorCode: "PATH_OUTSIDE_WORKSPACE" });
  await writeFile(join(project, name), "inside");
  const original = fs.realpath;
  t.mock.method(fs, "realpath", async path => {
    if (path === project) throw Object.assign(new Error("denied"), { code: "EACCES" });
    if (path === join(project, "offline.mp4")) throw Object.assign(new Error("offline"), { code: "ENETUNREACH" });
    return original(path);
  });
  await assert.rejects(prepare(name), { errorCode: "EACCES", message: /denied/ });
  await assert.rejects(prepare("offline.mp4"), { errorCode: "ENETUNREACH", message: /offline/ });
});

test("正文中的图片保存位置与可读取的媒体引用", async (t) => {
  const { data, path } = await fixture(t);
  const attachment = { path, name: "pasted-a.png", kind: "image", mimeType: "image/png" };
  const content = `compare @${path} with the rest`;
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    true,
    {},
    content,
  );
  assert.equal(prepared.message.kind, "image");
  assert.equal(prepared.message.inlinePath, `@${path}`);
  assert.equal(prepared.inlineData, undefined);
  assert.deepEqual(prepared.mediaRef, {
    ref: prepared.message.ref,
    mimeType: "image/png",
    size: png.length,
  });
  assert.match(prepared.mediaRef.ref, /^attachments\/[a-f0-9]{64}$/);
  assert.deepEqual(await readFile(join(data, prepared.mediaRef.ref)), png);
  assert.equal(appendPromptFallbackPaths(content, [prepared]), content);
});

test("像素尺寸超过准入上限的图片使用文件回退", async (t) => {
  const { data, path } = await fixture(t);
  // A small, valid PNG header for a 780 x 14182 full-page screenshot (#1913).
  const tall = Buffer.from(png);
  tall.writeUInt32BE(780, 16);
  tall.writeUInt32BE(14182, 20);
  await writeFile(path, tall);
  const attachment = { path, name: "pasted-a.png", kind: "image", mimeType: "image/png" };
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    true,
    {},
    "look at this",
  );
  assert.equal(prepared.message.kind, "image");
  assert.match(prepared.message.ref, /^attachments\//);
  assert.equal(prepared.inlineData, undefined);
  assert.ok(appendPromptFallbackPaths("look at this", [prepared]).includes(prepared.fallbackPath));
});

test("未在正文中引用的图片不记录行内位置并保留文件回退", async (t) => {
  const { data, path } = await fixture(t);
  const attachment = { path, name: "pasted-a.png", kind: "image", mimeType: "image/png" };
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    false,
    {},
    "look at this",
  );
  assert.equal(prepared.message.inlinePath, undefined);
  assert.equal(prepared.inlineData, undefined);
  assert.equal(prepared.mediaRef, undefined);
  const text = appendPromptFallbackPaths("look at this", [prepared]);
  assert.ok(text.startsWith("look at this"));
  assert.ok(text.includes(path));
});

test("正文引用历史附件时仍追加可用的回放路径", async (t) => {
  const { data } = await fixture(t);
  const ref = `attachments/${"a".repeat(64)}`;
  await mkdir(join(data, "attachments"), { recursive: true });
  await writeFile(join(data, ref), png);
  const attachment = { path: ref, name: "a.png", kind: "image", mimeType: "image/png" };
  const content = `look @${ref}`;
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    false,
    {},
    content,
  );
  assert.equal(prepared.message.inlinePath, `@${ref}`);
  assert.equal(prepared.mediaRef, undefined);
  const text = appendPromptFallbackPaths(content, [prepared]);
  assert.ok(text.startsWith(content));
  assert.notEqual(prepared.fallbackPath, ref);
  assert.ok(text.includes(prepared.fallbackPath));
  assert.deepEqual(await readFile(prepared.fallbackPath), png);
});

test("图片媒体引用与旧内联数据均不追加文件回退", async (t) => {
  const { data, path } = await fixture(t);
  const [prepared] = await preparePromptAttachments(
    data, sessionId, undefined,
    [{ path, name: "pasted-a.png", kind: "image", mimeType: "image/png" }],
    true, {}, "look at this",
  );
  assert.equal(prepared.message.inlinePath, undefined);
  assert.ok(prepared.mediaRef);
  assert.equal(appendPromptFallbackPaths("look at this", [prepared]), "look at this");
  const legacy = { ...prepared, mediaRef: undefined, inlineData: png.toString("base64") };
  assert.equal(appendPromptFallbackPaths("look at this", [legacy]), "look at this");
});

test("普通音频在原生模型保留正文位置，不重复附加路径", async (t) => {
  const { data, path } = await fixture(t);
  const audioPath = join(path, "..", "recording.wav");
  await writeFile(audioPath, Buffer.from("audio-fixture"));
  const content = `listen @${audioPath} please`;
  const [prepared] = await preparePromptAttachments(
    data, sessionId, undefined,
    [{ path: audioPath, name: "recording.wav", kind: "file", mimeType: "audio/wav" }],
    false, { supportsAudio: true }, content, true,
  );
  assert.equal(prepared.message.kind, "file");
  assert.equal(prepared.message.inlinePath, `@${audioPath}`);
  assert.equal(prepared.enhancementRef, undefined);
  assert.equal(prepared.mediaRef?.mimeType, "audio/wav");
  assert.equal(appendPromptFallbackPaths(content, [prepared]), content);
});

test("line ranges stay deferred and cannot escape the session project", async (t) => {
  const { data, path: outside } = await fixture(t);
  const project = join(dirname(data), "project");
  const path = join(project, "sample.txt");
  const escape = join(project, "escape.png");
  await mkdir(project);
  await writeFile(path, "before\nselected\nafter\n");
  await symlink(outside, escape, "file");
  const range = { start: 2, end: 2 };
  const attachment = { path, name: "sample.txt", kind: "file", lineRange: range };
  const [prepared] = await preparePromptAttachments(data, sessionId, project, [attachment], false, "Review this");
  assert.deepEqual(prepared.message.lineRange, range);
  assert.equal(prepared.message.ref, path);
  assert.equal(prepared.inlineData, undefined);
  assert.equal(appendPromptFallbackPaths("Review this", [prepared]), "Review this");

  for (const references of [
    Array.from({ length: 5 }, () => attachment),
    [{ ...attachment, lineRange: { start: 1, end: 9e15 } }],
    [{ ...attachment, lineRange: { start: 1, end: 4001 } }],
  ]) {
    await assert.rejects(
      preparePromptAttachments(data, sessionId, project, references, false, "Review this"),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }

  for (const invalidPath of [outside, escape]) {
    await assert.rejects(
      preparePromptAttachments(data, sessionId, project, [{ ...attachment, path: invalidPath }], false, ""),
      /Invalid file line reference/,
    );
  }
});

test("录音沿用音频的路径引用、原生外链与增强策略", async t => {
  const { data, path } = await fixture(t);
  const name = "pi-voice-3000.wav";
  const file = { path: join(dirname(path), name), kind: "file", name, mimeType: "audio/wav" };
  await writeFile(file.path, "voice");
  const [fallback] = await preparePromptAttachments(data, sessionId, undefined, [file], false);
  assert.ok(appendPromptFallbackPaths("", [fallback]).includes(name));
  const [native] = await preparePromptAttachments(data, sessionId, undefined, [file], false,
    { supportsAudio: true, audioTransport: "url", maxInlineRequestBytes: 1 }, "", true);
  assert.equal(native.mediaRef.mimeType, "audio/wav");
  assert.equal(native.enhancementRef, undefined);
  const [prepared] = await preparePromptAttachments(data, sessionId, undefined, [file], false, {}, "", true);
  assert.equal(prepared.mediaRef, undefined);
  assert.equal(prepared.enhancementRef.ref, prepared.message.ref);
  assert.equal(await readFile(join(data, prepared.message.ref), "utf8"), "voice");
  assert.equal(appendPromptFallbackPaths("", [prepared]), "");
});

test("剪贴板的本地音乐引用验证归属后存为音频附件", async t => {
  const { referenceComposerFiles } = await import("../electron/main/composer-file-references.ts");
  const { data } = await fixture(t);
  const path = join(dirname(data), "music.mp3");
  await writeFile(path, "music");
  const [file] = await referenceComposerFiles(data, sessionId, undefined, [path]);
  const [item] = await preparePromptAttachments(data, sessionId, undefined, [file], false, {}, `@${file.path}`, true);
  assert.equal(item.message.inlinePath, `@${file.path}`);
  assert.equal(item.enhancementRef.mimeType, "audio/mpeg");
  assert.equal(await readFile(join(data, item.message.ref), "utf8"), "music");
  await assert.rejects(preparePromptAttachments(data, "other", undefined, [file], false, {}, "", true));
});

test("超限视频保留可读路径，音频仍直传，合计超限优先移出大文件", async t => {
  const { data, path } = await fixture(t);
  const files = ["small.wav", "big.mp4", "last.mp3"].map(name => ({ kind: "file", name, path: join(dirname(path), name) }));
  await Promise.all(files.map((file, i) => writeFile(file.path, i === 1 ? "123456789" : "123")));
  for (const limits of [{ maxInlineVideoMB: 0.000008 }, { maxInlineRequestBytes: 20 }]) {
    const items = await preparePromptAttachments(data, sessionId, undefined, files, false,
      { supportsAudio: true, supportsVideo: true, ...limits });
    assert.deepEqual(items.map(item => item.mediaRef?.mimeType), ["audio/wav", undefined, "audio/mpeg"]);
    const text = appendPromptFallbackPaths("分析", items);
    assert.match(text, /媒体未载入.*big\.mp4.*上限/);
    assert.doesNotMatch(text, /small\.wav|last\.mp3|attachments\//);
    assert.equal(await readFile(items[1].fallbackPath, "utf8"), "123456789");
  }
});

test("已存储的超限录音使用带扩展名的会话副本，不直传内部引用", async t => {
  const { data } = await fixture(t);
  const ref = `attachments/${"a".repeat(64)}`;
  await mkdir(join(data, "attachments"));
  await writeFile(join(data, ref), "voice");
  const [item] = await preparePromptAttachments(data, sessionId, undefined,
    [{ kind: "file", name: "pi-voice-500.wav", path: ref }], false, { supportsAudio: true, maxInlineAudioMB: 0.000004 });
  assert.equal(item.mediaRef, undefined);
  assert.match(item.fallbackPath, /pi-voice-500\.wav$/);
  assert.equal(await readFile(item.fallbackPath, "utf8"), "voice");
  assert.match(appendPromptFallbackPaths("", [item]), /pi-voice-500\.wav.*Base64/);
});
