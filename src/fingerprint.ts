/**
 * 原声指纹：对完整文件字节计算 SHA-256。
 *
 * 认的是文件内容，与文件名无关：
 *  - 改名但字节不变 → 同一指纹，留稿照常套用；
 *  - 同名同大小但内容不同 → 指纹不同，不能套用别人的稿。
 *
 * 指纹本身只是 32 字节摘要，不含录音内容；本机存储里也不会落下任何音频字节。
 */

export class FingerprintError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FingerprintError';
  }
}

/** 对一段字节计算 SHA-256，返回小写十六进制（64 字符）。 */
export async function fingerprintBytes(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return toHex(new Uint8Array(digest));
}

/** 读取整个文件并计算指纹；读失败给出可读错误。 */
export async function fingerprintFile(file: Blob): Promise<string> {
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new FingerprintError('读取文件失败，无法计算原声指纹。');
  }
  return fingerprintBytes(buffer);
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

/** 展示用短指纹，完整指纹仍参与全部匹配判断。 */
export function shortFingerprint(fingerprint: string): string {
  return fingerprint.length > 12 ? `${fingerprint.slice(0, 12)}…` : fingerprint;
}
