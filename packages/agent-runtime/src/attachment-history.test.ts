import { describe, expect, it } from "vitest";
import { MediaStore } from "./media-store.js";
import { hydrateAttachmentHistory } from "./attachment-history.js";
import type { UiMessage } from "@pi-desktop/shared";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import os from "node:os";

async function withTempDir(run: (path: string) => Promise<void>): Promise<void> {
  const path = await mkdtemp(join(os.tmpdir(), "test-attachment-history-"));
  try {
    await run(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

function userMessage(
  id: string,
  attachments: NonNullable<UiMessage["attachments"]>,
): UiMessage {
  return {
    id,
    role: "user",
    content: id,
    createdAt: new Date().toISOString(),
    attachments,
  };
}

describe("hydrateAttachmentHistory", () => {
  it("重开会话恢复纯语音和行内录音，不占用图片预算", async () => {
    await withTempDir(async tmp => {
      const attachmentsDir = join(tmp, "attachments");
      const store = new MediaStore(attachmentsDir);
      const clip = await store.putBase64("AQID", "audio/wav");
      const voice = { name: "pi-voice-12000.wav", ref: clip.ref, kind: "file" as const, mimeType: clip.mimeType };
      const image = resolve(tmp, "sample.png");
      await writeFile(image, "png");
      const history = [
        userMessage("旧图", [{ name: "sample.png", ref: image, kind: "image", mimeType: "image/png" }]),
        { ...userMessage("纯语音", [voice]), content: "" },
        { ...userMessage("混排", [{ ...voice, inlinePath: "@录音" }]), content: "按照 @录音 继续" },
      ];
      const restored = await hydrateAttachmentHistory(history, {
        projectPath: tmp, attachmentsDir, supportsVision: true, supportsAudio: true,
        maxInlinedImageBytes: 3,
      });
      expect(restored[0].attachments?.[0].mediaRef?.size).toBe(3);
      expect(restored[0].content).toBe("旧图");
      for (const message of restored.slice(1)) expect(message.attachments?.[0].mediaRef).toEqual(clip);
      expect(restored[1].content).toBe("");
      expect(restored[2].content).toBe("按照 @录音 继续");
      expect(restored[2].attachments?.[0].inlinePath).toBe("@录音");
    });
  });

  it("录音外链不占内联预算，内联超限或不支持音频则保留文件引用", async () => {
    await withTempDir(async tmp => {
      const ref = resolve(tmp, "voice.wav");
      await writeFile(ref, "abc");
      const history = [userMessage("录音", [{ name: "pi-voice-10.wav", ref, kind: "file", mimeType: "audio/wav" }])];
      const options = {
        projectPath: tmp, attachmentsDir: join(tmp, "attachments"), supportsVision: false, supportsAudio: true,
        audioTransport: "url" as const, maxInlineRequestBytes: 4,
      };
      const [restored] = await hydrateAttachmentHistory(history, options);
      expect(restored.attachments?.[0].mediaRef?.size).toBe(3);
      for (const override of [{ audioTransport: "base64" as const }, { supportsAudio: false }]) {
        const [skipped] = await hydrateAttachmentHistory(history, { ...options, ...override });
        expect(skipped.attachments?.[0].mediaRef).toBeUndefined();
        expect(skipped.content).toContain(await realpath(ref));
      }
    });
  });

  it("已降级的附件在历史重放中仍为文件引用，不因可用预算变大而上传", async () => {
    await withTempDir(async tmp => {
      const attachmentsDir = join(tmp, "attachments");
      const source = await new MediaStore(attachmentsDir).putBase64("AQID", "video/mp4");
      const history = [userMessage("继续", [{ ...source, kind: "file", name: "clip.mp4", text: "超过请求上限" }])];
      const [item] = await hydrateAttachmentHistory(history, {
        scratchDir: tmp, attachmentsDir, supportsVision: false, supportsVideo: true, videoTransport: "url",
      });
      expect(item.attachments?.[0].mediaRef).toBeUndefined();
      expect(item.content).toContain("clip.mp4");
      expect(item.content).toContain("超过请求上限");
    });
  });

  it("音视频优先恢复原件，不支持、单文件超限或请求预算不足时保留摘要且不追加路径", async () => {
    await withTempDir(async tmp => {
      const attachmentsDir = join(tmp, "attachments");
      const store = new MediaStore(attachmentsDir);
      const summary = { text: "摘要", providerId: "p", modelId: "m", createdAt: new Date().toISOString(), promptHash: "h" };
      const history = [userMessage("混排", [
        { kind: "file", name: "a.wav", ...await store.putBase64("AQID", "audio/wav"), audioUnderstanding: { ...summary, audioId: "a" } },
        { kind: "file", name: "b.mp4", ...await store.putBase64("BAUG", "video/mp4"), videoUnderstanding: { ...summary, videoId: "b" } },
      ])];
      const options = { attachmentsDir, supportsVision: false, supportsAudio: true, supportsVideo: true };
      const [native] = await hydrateAttachmentHistory(history, options);
      expect(native.attachments?.map(item => item.mediaRef?.mimeType)).toEqual(["audio/wav", "video/mp4"]);
      for (const override of [
        { supportsAudio: false, supportsVideo: false },
        { maxInlineAudioMB: 0, maxInlineVideoMB: 0 },
        { maxInlineRequestBytes: 4 },
      ]) {
        const [restored] = await hydrateAttachmentHistory(history, { ...options, ...override });
        expect(restored.content).toBe("混排");
        expect(restored.attachments).toMatchObject(history[0].attachments!);
        expect(restored.attachments?.map(item => item.mediaRef)).toEqual([undefined, undefined]);
      }
    });
  });

  it("按当前的独立传输配置恢复混排媒体，外链不挤占内联预算", async () => {
    await withTempDir(async tmp => {
      const attachmentsDir = join(tmp, "attachments");
      const store = new MediaStore(attachmentsDir);
      const history = [userMessage("@图 @音 @视频", [
        { kind: "image", name: "a.png", inlinePath: "@图", ...await store.putBase64("AQID", "image/png") },
        { kind: "file", name: "a.mp3", inlinePath: "@音", ...await store.putBase64("BAUG", "audio/mpeg") },
        { kind: "file", name: "a.mp4", inlinePath: "@视频", ...await store.putBase64("BwgJ", "video/mp4") },
      ])];
      const [message] = await hydrateAttachmentHistory(history, {
        attachmentsDir, supportsVision: true, supportsAudio: true, supportsVideo: true,
        imageTransport: "url", videoTransport: "url", maxInlinedImageBytes: 0, maxInlineRequestBytes: 5,
      });
      expect(message.content).toBe(history[0].content);
      expect(message.attachments?.map(a => a.mediaRef?.mimeType)).toEqual(["image/png", "audio/mpeg", "video/mp4"]);
      const [disabled] = await hydrateAttachmentHistory(history, {
        attachmentsDir, scratchDir: tmp, supportsVision: true, supportsAudio: true, supportsVideo: false,
      });
      expect(disabled.attachments?.[2].mediaRef).toBeUndefined();
      expect(disabled.content).toMatch(/[a-f0-9]{12}-a\.mp4/);
      expect(message.attachments?.map(a => a.inlinePath)).toEqual(["@图", "@音", "@视频"]);
    });
  });

  it("restores audio independently of vision and leaves disabled video as a file reference", async () => {
    await withTempDir(async (tmp) => {
      const audio = resolve(tmp, "audio-blob");
      const video = resolve(tmp, "video-blob");
      await writeFile(audio, "audio-bytes");
      await writeFile(video, "video-bytes");
      const hydrated = await hydrateAttachmentHistory([userMessage("media", [
        { name: "sample.mp3", ref: audio, kind: "file", mimeType: "application/octet-stream" },
        { name: "sample.mp4", ref: video, kind: "file", mimeType: "video/mp4" },
      ])], { projectPath: tmp, attachmentsDir: join(tmp, "attachments"), supportsVision: false, supportsAudio: true, supportsVideo: false });
      expect(hydrated[0].attachments?.[0]).toMatchObject({
        kind: "file", mimeType: "audio/mpeg", mediaRef: { size: 11, mimeType: "audio/mpeg" },
      });
      expect(hydrated[0].attachments?.[1].data).toBeUndefined();
      expect(hydrated[0].content).toContain(await realpath(video));
    });
  });
  it("按文件引用恢复支持的图片，发送时可读取原始内容", async () => {
    await withTempDir(async (tmp) => {
      const imgPath = resolve(tmp, "sample.png");
      await writeFile(imgPath, "fake-png-bytes");
      const history = [
        userMessage("msg-1", [
          {
            name: "sample.png",
            ref: imgPath,
            kind: "image",
            mimeType: "image/png",
            size: 14,
          },
        ]),
      ];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp, attachmentsDir: join(tmp, "attachments"),
        supportsVision: true,
      });

      expect(await new MediaStore(join(tmp, "attachments")).read(hydrated[0]!.attachments![0].mediaRef!)).toBe(
        Buffer.from("fake-png-bytes").toString("base64"),
      );
    });
  });

  it("does not let a pixel-limit rejection consume the history byte budget", async () => {
    await withTempDir(async (tmp) => {
      const olderBytes = Buffer.from("fake-png-bytes");
      const olderPath = resolve(tmp, "older.png");
      await writeFile(olderPath, olderBytes);
      const newerPath = resolve(tmp, "page.png");
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(header);
      header.write("IHDR", 12, "latin1");
      header.writeUInt32BE(780, 16);
      header.writeUInt32BE(14182, 20);
      await writeFile(newerPath, header);
      const history = [
        userMessage("older", [
          {
            name: "older.png",
            ref: olderPath,
            kind: "image",
            mimeType: "image/png",
            size: olderBytes.length,
          },
        ]),
        userMessage("newer", [
          {
            name: "page.png",
            ref: newerPath,
            kind: "image",
            mimeType: "image/png",
            size: header.length,
          },
        ]),
      ];

      const attachmentsDir = join(tmp, "attachments");
      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        attachmentsDir,
        supportsVision: true,
        // Fits either image alone, not both. The newer one is over 8000 px.
        maxInlinedImageBytes: 40,
      });

      expect(hydrated[1]?.attachments?.[0]?.mediaRef).toBeUndefined();
      expect(hydrated[1]?.content).toContain("page.png");
      expect(await new MediaStore(attachmentsDir).read(hydrated[0]!.attachments![0].mediaRef!)).toBe(
        olderBytes.toString("base64"),
      );
    });
  });

  it("keeps the path fallback for an image past the pixel limit (#1913)", async () => {
    await withTempDir(async (tmp) => {
      const imgPath = resolve(tmp, "page.png");
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(header);
      header.write("IHDR", 12, "latin1");
      header.writeUInt32BE(780, 16);
      header.writeUInt32BE(14182, 20);
      await writeFile(imgPath, header);
      const history = [
        userMessage("msg-1", [
          { name: "page.png", ref: imgPath, kind: "image", mimeType: "image/png", size: 33 },
        ]),
      ];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        supportsVision: true,
      });

      expect(hydrated[0]?.attachments?.[0]?.mediaRef).toBeUndefined();
      expect(hydrated[0]?.content).toContain(imgPath);
    });
  });

  it("preserves historical image turns beyond ten messages when within the default byte budget", async () => {
    await withTempDir(async (tmp) => {
      const history: UiMessage[] = [];
      const payloads: string[] = [];
      for (let i = 1; i <= 12; i++) {
        const payload = `image-${i}`;
        const imgPath = resolve(tmp, `sample-${i}.png`);
        await writeFile(imgPath, payload);
        payloads.push(payload);
        history.push(
          userMessage(`msg-${i}`, [
            {
              name: `sample-${i}.png`,
              ref: imgPath,
              kind: "image",
              mimeType: "image/png",
              size: payload.length,
            },
          ]),
        );
      }

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp, attachmentsDir: join(tmp, "attachments"),
        supportsVision: true,
      });

      for (let i = 0; i < payloads.length; i++) {
        expect(await new MediaStore(join(tmp, "attachments")).read(hydrated[i]!.attachments![0].mediaRef!)).toBe(
          Buffer.from(payloads[i]!).toString("base64"),
        );
      }
    });
  });

  it("bounds actual aggregate bytes across many attachments in one message", async () => {
    await withTempDir(async (tmp) => {
      const attachments: NonNullable<UiMessage["attachments"]> = [];
      for (let i = 1; i <= 5; i++) {
        const imgPath = resolve(tmp, `burst-${i}.png`);
        await writeFile(imgPath, "x".repeat(100));
        attachments.push({
          name: `burst-${i}.png`,
          ref: imgPath,
          kind: "image",
          mimeType: "image/png",
          // Deliberately incorrect metadata must not bypass the actual byte budget.
          size: 1,
          ...(i === 1 ? { data: "stale-base64-must-be-cleared" } : {}),
        });
      }
      const history = [userMessage("msg-burst", attachments)];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp, attachmentsDir: join(tmp, "attachments"),
        supportsVision: true,
        maxInlinedImageBytes: 250,
      });
      const result = hydrated[0];
      expect(result?.attachments?.map((attachment) => attachment.mediaRef?.size)).toEqual([
        undefined,
        undefined,
        undefined,
        100,
        100,
      ]);
      for (let i = 1; i <= 3; i++) {
        expect(result?.content).toContain(`burst-${i}.png`);
        expect(result?.attachments?.[i - 1]?.ref).toContain(`burst-${i}.png`);
      }
    });
  });

  it("treats a zero history byte budget as no images inlined", async () => {
    await withTempDir(async (tmp) => {
      const imgPath = resolve(tmp, "sample.png");
      await writeFile(imgPath, "image");
      const history = [
        userMessage("msg-1", [
          {
            name: "sample.png",
            ref: imgPath,
            kind: "image",
            mimeType: "image/png",
            size: 5,
          },
        ]),
      ];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp, attachmentsDir: join(tmp, "attachments"),
        supportsVision: true,
        maxInlinedImageBytes: 0,
      });

      expect(hydrated[0]?.attachments?.[0]?.mediaRef).toBeUndefined();
      expect(hydrated[0]?.content).toContain("sample.png");
    });
  });
});
