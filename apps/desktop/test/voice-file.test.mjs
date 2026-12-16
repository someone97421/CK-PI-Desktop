import assert from "node:assert/strict";
import test from "node:test";
import { hasAudioHeader } from "../electron/main/ipc/voice-file.ts";

test("无扩展名的录音和普通音频按文件头识别", () => {
  for (const header of [
    "RIFF....WAVE", "FORM....AIFF", "fLaC........", "ID3\x04........",
    "\xff\xfb\x90.........", "\xff\xf1\x50.........", "....ftypM4A ",
    "OggS" + "\0".repeat(24) + "OpusHead", "\x1a\x45\xdf\xa3webmA_OPUS",
  ]) assert.equal(hasAudioHeader(Buffer.from(header, "latin1")), true, header);
});

test("不把文本、图像、视频和截断的文件头作为音频返回", () => {
  for (const header of ["", "RIFF", "RIFF....WEBP", "....ftypisomvide...soun", "OggS....theora", "<html>audio/mpeg", "\xff\xff\xff........."]) {
    assert.equal(hasAudioHeader(Buffer.from(header, "latin1")), false, header);
  }
});
