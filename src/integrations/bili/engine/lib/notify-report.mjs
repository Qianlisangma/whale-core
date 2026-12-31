// 评论/回复/动态成功后的报备：POST 到 whale-core 核心报备中心（DSH 侧栏「小汐报备」）。
// 不再往 QQ 发评论/动态报备；向主人的推荐仍走原来的 runtime.notifyBiliOwner（QQ 私聊），与本文件无关。
// 嵌套发送（share-dynamic / daily 调 dynamic*.mjs）由父命令带 WHALE_BILI_REPORT_CHILD=1 抑制，父命令只报备一次。
/**
 * @param {{title?: string, text?: string, kind?: string, bvid?: string, rpid?: string, dynId?: string, url?: string}} report
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, skipped?: boolean, id?: string, error?: string, code?: string}>}
 */
export async function sendReport(report = {}, { timeoutMs = 15000 } = {}) {
  if (process.env.WHALE_BILI_REPORT_CHILD === '1') return { ok: true, skipped: true, reason: 'parent_will_report' }
  const title = String(report.title || '小汐报备').slice(0, 120)
  const text = String(report.text || '').trim()
  if (!text) return { ok: false, code: 'REPORT_EMPTY', error: '报备正文为空' }
  const url = String(process.env.WHALE_CORE_REPORT_URL || '').trim()
  const token = String(process.env.WHALE_CORE_NOTIFY_TOKEN || '').trim()
  if (!url) return { ok: false, code: 'REPORT_STORE_UNAVAILABLE', error: 'whale-core 宿主未注入报备地址' }
  const payload = {
    title, text, kind: report.kind || 'other',
    ...(report.bvid ? { bvid: String(report.bvid) } : {}),
    ...(report.rpid ? { rpid: String(report.rpid) } : {}),
    ...(report.dynId ? { dynId: String(report.dynId) } : {}),
    ...(report.url ? { url: String(report.url) } : {}),
    source: 'bili',
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-console-token': token },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok || !body || body.ok === false) {
      return { ok: false, code: body?.error || 'REPORT_STORE_FAILED', error: String(body?.message || body?.error || `HTTP ${res.status}`) }
    }
    return { ok: true, id: body?.report?.id || body?.id || '', title }
  } catch (e) {
    return { ok: false, code: 'REPORT_STORE_UNREACHABLE', error: String(e?.message || e) }
  }
}

export default sendReport
