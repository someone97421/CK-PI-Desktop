/** 仅识别音频文件头；实际解码交给播放器。 */
export function hasAudioHeader(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  const magic = bytes.toString("latin1", 0, 4);
  const form = bytes.toString("latin1", 8, 12);
  if (magic === "RIFF") return form === "WAVE";
  if (magic === "FORM") return form === "AIFF" || form === "AIFC";
  if (magic === "fLaC") return true;
  if (magic === "OggS") return /OpusHead|\x01vorbis|Speex   |\x7fFLAC/.test(bytes.toString("latin1", 27, 300));
  if (bytes.toString("latin1", 4, 8) === "ftyp") {
    return form === "M4A " || (bytes.includes("soun") && !bytes.includes("vide"));
  }
  if (bytes.readUInt32BE() === 0x1a45dfa3) {
    const header = bytes.toString("latin1", 0, 4096);
    return /A_OPUS|A_VORBIS/.test(header) && !header.includes("V_");
  }
  if (magic.startsWith("ID3")) return bytes[3] >= 2 && bytes[3] <= 4;
  // MPEG 音频帧或 AAC ADTS 同步字，排除保留的版本、码率与采样率。
  if (bytes[0] !== 0xff || (bytes[1] & 0xe0) !== 0xe0) return false;
  if ((bytes[1] & 6) === 0) return (bytes[1] & 0xf6) === 0xf0 && (bytes[2] & 0x3c) <= 0x30;
  return (bytes[1] & 0x18) !== 8 && (bytes[2] & 0xf0) !== 0xf0 && (bytes[2] & 12) !== 12;
}
