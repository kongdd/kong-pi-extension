import { crc32 } from "node:zlib";

export const MAX_PNG = 18 * 1024 * 1024;
const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

// 校验分块和 CRC，不在 TUI 主线程解压整张图片。
export function isPng(data: Buffer): boolean {
  if (data.length > MAX_PNG || !data.subarray(0, 8).equals(SIGNATURE)) return false;

  let imageBytes = 0;
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > data.length) return false;
    if (crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return false;

    const type = data.toString("latin1", offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== "IHDR" || size !== 13) return false;
      const pixels = data.readUInt32BE(16) * data.readUInt32BE(20);
      if (!pixels || pixels > 64_000_000) return false;
    } else if (type === "IHDR") return false;
    if (type === "IDAT") imageBytes += size;
    if (type === "IEND") return size === 0 && imageBytes > 0 && end + 4 === data.length;
    offset = end + 4;
  }
  return false;
}
