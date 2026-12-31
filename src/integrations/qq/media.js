// QQ 入站图片 / 表情包读取：从 QQ 图片 URL 或 SnowLuma get_image 的 base64 取图，做格式/大小校验并返回可给模型看的图像数据。
// 不把图片写进记忆库正文；图片内容只在工具的 MCP image content 里返回给当前模型。
import { validateFetchUrl } from '../websearch/safe-fetch.js';

export const DEFAULT_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 20000;
const MEDIA_MAX_REDIRECTS = 4;
const ALLOWED_MEDIA_HOST_SUFFIXES = ['qq.com', 'qq.com.cn', 'qpic.cn', 'gtimg.cn'];

function isAllowedMediaHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return ALLOWED_MEDIA_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** 判断图片字节的真实格式；只接受 PNG / JPEG / GIF / WebP。 */
export function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

/** 只把安全缓存文件名（如 228CF...jpg）交给 SnowLuma get_image；拒绝路径/URL/协议前缀。 */
export function isSafeMediaFileRef(file) {
  const s = String(file ?? '').trim();
  if (!s || s.length > 300) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (/[\\/]/.test(s) || s.includes('..')) return false;
  if (/^(?:[a-zA-Z]:|file:|https?:|base64:|data:)/i.test(s)) return false;
  return /^[\w.+=@-]+$/.test(s);
}

/** 解码 base64://、data:image/...;base64, 或纯 base64；内容必须是可识别图片。 */
export function decodeBase64Image(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s) return null;
  if (s.startsWith('base64://')) s = s.slice('base64://'.length);
  else {
    const dataUrl = /^data:image\/[\w.+-]+;base64,([\s\S]+)$/i.exec(s);
    if (dataUrl) s = dataUrl[1];
    else if (!/^[A-Za-z0-9+/=\s]+$/.test(s)) return null;
  }
  s = s.replace(/\s+/g, '');
  if (!s || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  const mimeType = sniffImageMime(buf);
  if (!mimeType) return null;
  return { buf, mimeType, bytes: buf.length };
}

/**
 * 下载 QQ 图片/表情 URL（仅允许 QQ 图片域名 + 公网 IP；跟随有限次重定向）。
 * @param {string} rawUrl
 * @param {{maxBytes?:number, timeoutMs?:number, fetchImpl?:Function}} [options]
 * @returns {Promise<{buf:Buffer, mimeType:string, bytes:number}>}
 */
export async function fetchImageFromUrl(rawUrl, options = {}) {
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Math.round(Number(options.maxBytes)) : DEFAULT_MEDIA_MAX_BYTES;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.round(Number(options.timeoutMs)) : MEDIA_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch');
  let current = String(rawUrl ?? '').trim();
  if (!current) throw new Error('图片 URL 为空');
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= MEDIA_MAX_REDIRECTS; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('图片下载超时');
    const validated = await validateFetchUrl(current, { timeoutMs: Math.max(1000, remaining), blockPrivateIps: true });
    const host = validated.url.hostname.toLowerCase();
    if (!isAllowedMediaHost(host)) throw new Error(`不允许的图片来源域名：${host}`);
    let res;
    try {
      res = await fetchImpl(validated.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: { accept: 'image/*,*/*;q=0.8' },
        signal: AbortSignal.timeout(Math.max(1000, remaining)),
      });
    } catch (e) {
      throw new Error(`图片下载失败：${e?.name === 'TimeoutError' ? '超时' : (e?.message || e)}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`图片下载重定向缺少 Location（HTTP ${res.status}）`);
      if (hop === MEDIA_MAX_REDIRECTS) throw new Error('图片下载重定向次数过多');
      try { current = new URL(loc, validated.url).toString(); } catch { throw new Error('图片下载重定向地址无效'); }
      continue;
    }
    if (res.status !== 200) throw new Error(`图片下载 HTTP ${res.status}`);
    const lengthHeader = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) throw new Error(`图片超过大小上限（${maxBytes} 字节）`);
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error(`图片超过大小上限（${maxBytes} 字节）`);
    const buf = Buffer.from(ab);
    const mimeType = sniffImageMime(buf);
    if (!mimeType) throw new Error('下载内容不是可识别的图片（PNG/JPEG/GIF/WebP）');
    return { buf, mimeType, bytes: buf.length };
  }
  throw new Error('图片下载重定向次数过多');
}
