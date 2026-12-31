// 本机 HTTP 小工具（不引第三方依赖）。
export function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
  } catch {
    try { res.end(); } catch {}
  }
}

/** 返回二进制响应（本地试听音频、语音管家素材等）；调用方自行确保内容与 Content-Type 匹配。 */
export function sendBinary(res, status, buffer, contentType = 'application/octet-stream', headers = {}) {
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
  try {
    res.writeHead(status, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': body.length,
      ...headers,
    });
    res.end(body);
  } catch {
    try { res.end(); } catch {}
  }
}

/** 只接受本机回环地址（含 IPv4 映射的 IPv6 形式）。 */
export function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.');
}
