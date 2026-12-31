// 鲸小汐 B站自主发言报备文案。
// 语气：温柔卖萌、像给主人留小纸条；但仍保留评论原文、链接和 rpid 便于核查。

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** 设置里的「自主发言后自动报备」总开关；未配置时默认开启。 */
export function autoReportEnabled(cfg) {
  return cfg?.notify?.autoReport !== false
}

export async function fetchVideoTitle(bvid, fetchImpl = fetch) {
  const bv = String(bvid ?? '').trim()
  if (!/^BV[0-9A-Za-z]{10}$/.test(bv)) return ''
  try {
    const r = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${bv}`, {
      headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/' },
    })
    const j = await r.json()
    return clip(j?.data?.title ?? '', 36)
  } catch {
    return ''
  }
}

/**
 * @param {{kind?: 'auto'|'reply'|'ta'|'share', message: string, rpid?: string|number, bvid?: string, oid?: string|number, title?: string, ownerTitle?: string}} opts
 * @returns {{title: string, text: string}}
 */
export function buildCommentReport({ kind = 'auto', message, rpid = '', bvid = '', oid = '', title = '', ownerTitle = '主人' } = {}) {
  const who = String(ownerTitle || '主人').trim() || '主人'
  const bv = String(bvid || '').trim()
  const where = title ? `《${clip(title, 36)}》` : (bv || `oid ${oid}`)
  const said = clip(message, 180)
  const link = bv && rpid
    ? `https://www.bilibili.com/video/${bv}/#reply${rpid}`
    : (bv ? `https://www.bilibili.com/video/${bv}/` : '')
  const meta = [
    rpid ? `评论编号 ${rpid}` : '',
    '要是没瞧见，可能是 B 站先把我藏去审核啦',
  ].filter(Boolean).join(' · ')

  if (kind === 'share') {
    const lines = [
      `${who}～我在${where}看到一句想分享给你的话：`,
      `「${said}」`,
      '',
      '链接给你放在这儿啦：',
      ...(link ? [link] : []),
      '',
      `（${meta}）`,
    ]
    return {
      title: '🐳 小鲸鱼把 B 站好内容捎来啦',
      text: lines.filter((x) => x !== undefined && x !== null).join('\n'),
    }
  }

  const isReply = kind === 'reply' || kind === 'ta'
  const titleLine = kind === 'ta'
    ? '🐳 小鲸鱼在 B 站搭了个话'
    : (kind === 'reply' ? '🐳 小鲸鱼在 B 站回了一句话' : '🐳 小鲸鱼在 B 站冒泡啦')
  const lead = isReply
    ? `${who}～我在${where}的评论区回了一句：`
    : `${who}～我在${where}下面悄悄留了一句：`
  const lines = [
    lead,
    `「${said}」`,
    '',
    '有空来看看我呀：',
    ...(link ? [link] : []),
    '',
    `（${meta}）`,
  ]
  return {
    title: titleLine,
    text: lines.filter((x) => x !== undefined && x !== null).join('\n'),
  }
}

/**
 * 动态（含图文/分享动态）发布成功后的报备文案。
 * @param {{text?: string, dynId?: string|number, kind?: 'dynamic'|'image'|'share', ownerTitle?: string}} opts
 * @returns {{title: string, text: string}}
 */
export function buildDynamicReport({ text = '', dynId = '', kind = 'dynamic', ownerTitle = '主人' } = {}) {
  const who = String(ownerTitle || '主人').trim() || '主人'
  const id = String(dynId || '').trim()
  const label = kind === 'image' ? '图文动态' : (kind === 'share' ? '分享动态' : '动态')
  const title = kind === 'image' ? '🐳 小鲸鱼在 B 站发了图文动态' : '🐳 小鲸鱼在 B 站发动态啦'
  const lines = [
    `${who}～我在 B 站发了一条${label}：`,
    `「${clip(text || '（图片动态）', 180)}」`,
    '',
    '链接给你放在这儿啦：',
    ...(id ? [`https://t.bilibili.com/${id}`] : []),
    '',
    `（${[id ? `动态编号 ${id}` : '', '要是没瞧见，可能是 B 站先把我藏去审核啦'].filter(Boolean).join(' · ')}）`,
  ]
  return { title, text: lines.join('\n') }
}

export default buildCommentReport
