/**
 * 从文件头识别图片格式和尺寸。只看前几个字节，不解码像素。
 * 认不出来时返回 null。用来拒绝「后缀是 .jpg、内容其实是 HTML 报错页」这类文件。
 */
export interface ImageInfo {
  mime: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  /** 认得出尺寸时才有。 */
  width?: number;
  height?: number;
}

export function detectImage(bytes: Uint8Array): ImageInfo | null {
  if (bytes.length < 12) return null;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view[0] === 0xff && view[1] === 0xd8) return jpegSize(view);
  if (u32(view, 0) === 0x89504e47) return { mime: 'image/png', width: u32(view, 16), height: u32(view, 20) };
  if (ascii(view, 0, 3) === 'GIF') return { mime: 'image/gif', width: u16(view, 6, false), height: u16(view, 8, false) };
  if (ascii(view, 0, 4) === 'RIFF' && ascii(view, 8, 12) === 'WEBP') return webpSize(view);
  return null;
}

function jpegSize(view: Uint8Array): ImageInfo | null {
  let i = 2;
  while (i + 4 <= view.length) {
    if (view[i] !== 0xff) return { mime: 'image/jpeg' };
    const marker = view[i + 1] ?? 0;
    // 这些是填充字节和单独出现的标记，没有长度字段。
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return { mime: 'image/jpeg' };
    const length = u16(view, i + 2);
    // SOF0 到 SOF15 里除去 JPG、DAC、JPEG-LS 扩展这几种，其余都带尺寸。遇到就返回，不再往下扫。
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > view.length) return { mime: 'image/jpeg' };
      return { mime: 'image/jpeg', height: u16(view, i + 5), width: u16(view, i + 7) };
    }
    i += 2 + length;
  }
  return { mime: 'image/jpeg' };
}

function webpSize(view: Uint8Array): ImageInfo | null {
  const kind = ascii(view, 12, 16);
  if (kind === 'VP8X') return { mime: 'image/webp', width: 1 + ((view[24] ?? 0) | ((view[25] ?? 0) << 8) | ((view[26] ?? 0) << 16)), height: 1 + ((view[27] ?? 0) | ((view[28] ?? 0) << 8) | ((view[29] ?? 0) << 16)) };
  if (kind === 'VP8L') {
    const b = u32(view, 21);
    return { mime: 'image/webp', width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
  }
  if (kind === 'VP8 ') return { mime: 'image/webp', width: u16(view, 26, false) & 0x3fff, height: u16(view, 28, false) & 0x3fff };
  return { mime: 'image/webp' };
}

function u16(view: Uint8Array, offset: number, bigEndian = true): number {
  const a = view[offset] ?? 0;
  const b = view[offset + 1] ?? 0;
  return bigEndian ? (a << 8) | b : a | (b << 8);
}

function u32(view: Uint8Array, offset: number): number {
  return ((view[offset] ?? 0) * 0x1000000) + ((view[offset + 1] ?? 0) << 16) + ((view[offset + 2] ?? 0) << 8) + (view[offset + 3] ?? 0);
}

function ascii(view: Uint8Array, start: number, end: number): string {
  let text = '';
  for (let i = start; i < end; i += 1) text += String.fromCharCode(view[i] ?? 0);
  return text;
}
