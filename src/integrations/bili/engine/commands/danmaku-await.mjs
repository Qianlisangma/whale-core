// 直播间弹幕监听（whale-core 重写，真正可用）：
// 出现“该回的弹幕”就退出，把命中消息交给调度器/agent 处理；本脚本不直接发弹幕。
//
//   node danmaku-await.mjs --room <房间号> [--scope owner|mention] [--operator-uid <uid>]
//        [--anchor-uid <uid>] [--timeout 900] [--interval 8] [--watch poll|ws]
//        [--seed] [--no-catchup] [--once] [--debug]
//
// 输出：
//   AWAIT_HIT {"uid":...,"uname":"...","dmid":"...","text":"...","why":"..."}
//   AWAIT_TIMEOUT ...
// 退出码：0=命中/超时/seed，2=参数错，3=凭据或配置错，6=直播间解析失败
import { accountBili, biliState } from '../lib/state-paths.mjs'
import { config } from '../lib/config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'

const argv = process.argv.slice(2)
const args = new Map()
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i]
  if (!a.startsWith('--')) continue
  const next = argv[i + 1]
  if (next === undefined || next.startsWith('--')) args.set(a.slice(2), true)
  else { args.set(a.slice(2), next); i += 1 }
}
const cfg = config()
const roomArg = String(args.get('room') ?? cfg.listen?.liveRoom ?? '').trim()
if (!roomArg) { console.error('需要 --room <房间号>'); process.exit(2) }
const scope = String(args.get('scope') ?? cfg.listen?.liveScope ?? 'owner').trim()
const operatorUid = Number(
  args.get('operator-uid') ?? (scope === 'owner' ? (cfg.owner?.mid ?? 0) : 0),
) || 0
const anchorUid = Number(args.get('anchor-uid') ?? 0) || 0
const timeoutSec = Math.max(10, Math.min(3600, Number(args.get('timeout') ?? 900) || 900))
const intervalMs = Math.max(2, Math.min(60, Number(args.get('interval') ?? 8) || 8)) * 1000
const watchMode = String(args.get('watch') ?? 'poll')
const ignoreUids = new Set(String(args.get('ignore-uid') ?? '').split(',').map((x) => Number(x.trim())).filter(Boolean))
const debug = args.has('debug')

const credPath = accountBili('credentials.json')
if (!fs.existsSync(credPath)) { console.error(`缺少凭据文件: ${credPath}`); process.exit(3) }
let cred
try { cred = JSON.parse(fs.readFileSync(credPath, 'utf8')) } catch { console.error('凭据文件不是合法 JSON'); process.exit(3) }
if (!cred?.sessdata) { console.error('凭据文件缺少 sessdata'); process.exit(3) }
const cookieHeader = [
  `SESSDATA=${cred.sessdata}`,
  cred.bili_jct ? `bili_jct=${cred.bili_jct}` : '',
  cred.buvid3 ? `buvid3=${cred.buvid3}` : '',
].filter(Boolean).join('; ')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const H = () => ({
  'user-agent': UA, referer: `https://live.bilibili.com/${roomArg}`,
  origin: 'https://live.bilibili.com', cookie: cookieHeader,
})
const log = (...a) => console.log(`[${new Date().toLocaleTimeString('zh-CN')}]`, ...a)
async function jget(url, timeoutMs = 9000) {
  const r = await fetch(url, { headers: H(), signal: AbortSignal.timeout(timeoutMs) })
  const text = await r.text()
  try { return JSON.parse(text) } catch { return { code: -1, message: `HTTP ${r.status} 非 JSON` } }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function jgetRetry(url, { attempts = 4, timeoutMs = 9000 } = {}) {
  let lastErr = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      const out = await jget(url, timeoutMs)
      if (out && out.code !== undefined) return out
      lastErr = new Error('响应缺少 code')
    } catch (e) { lastErr = e }
    if (i + 1 < attempts) await sleep(1000 * (i + 1))
  }
  throw lastErr || new Error('网络请求失败')
}

// 状态文件：角色级 await-state.json，跨进程保留已处理 id 与短时去重文本。
const stateFile = biliState('await-state.json')
let state = {}
try {
  if (fs.existsSync(stateFile)) {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}
  }
} catch {
  try { fs.renameSync(stateFile, `${stateFile}.corrupt-${Date.now()}`) } catch {}
  state = {}
}
const recentIds = new Set(Array.isArray(state.recentIds) ? state.recentIds.map(String) : [])
const recentTexts = new Map(Array.isArray(state.recentTexts) ? state.recentTexts : [])
function saveState() {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    const payload = JSON.stringify({
      lastTs: Date.now(), at: new Date().toISOString(),
      recentIds: [...recentIds].slice(-100),
      recentTexts: [...recentTexts.entries()].slice(-30),
    }, null, 2) + '\n'
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, payload, 'utf8')
    fs.renameSync(tmp, stateFile)
  } catch {}
}

// 自身可被 @ 的名字：配置 aliases + self.name + nav 实际昵称
const SELF_NAMES = [...new Set([...(cfg.aliases || []), cfg.self?.name || ''].map(String).map((x) => x.trim()).filter(Boolean))]
let selfUid = Number(cfg.self?.mid ?? 0) || 0
try {
  const nav = await jget('https://api.bilibili.com/x/web-interface/nav')
  if (nav?.data?.mid) { selfUid = Number(nav.data.mid); if (nav.data.uname) SELF_NAMES.push(String(nav.data.uname)) }
} catch {}
const selfNames = [...new Set(SELF_NAMES)]
if (selfUid && operatorUid && selfUid === operatorUid) {
  // 同号用户：避免自己发的弹幕触发自己无限回复。显式 owner 同号时仍保留 @ 自己 的触发。
  log('注意：监听账号与 operator 为同一个账号，将忽略自己发送的弹幕')
}

const BOT_TEMPLATE = new RegExp([
  '^欢迎', '喜欢主播', '点点关注|点个关注', '支持主播', '小礼物', '^感谢', '^谢谢',
  '舰长.*打call', '打call', '比心心', '老板心意', '^好哒', '夸我|宝宝的支持|谢谢宝宝',
  '收到.*科普|科普收到', '感谢关注|谢谢关注', '盲盒', '^晚上好|^早上好|^下午好$',
].join('|'))

function decide(uid, text) {
  const msg = String(text || '')
  if (uid === selfUid) return { hit: false, why: '', reason: '自己发的弹幕' }
  if (ignoreUids.has(uid)) return { hit: false, why: '', reason: '忽略名单' }
  const mention = selfNames.some((n) => msg.includes(`@${n}`))
  if (mention) return { hit: true, why: '@了我' }
  if (operatorUid && uid === operatorUid) return { hit: true, why: 'operator' }
  if (anchorUid && uid === anchorUid && !BOT_TEMPLATE.test(msg)) return { hit: true, why: 'anchor' }
  return { hit: false, why: '', reason: uid === anchorUid ? 'anchor 模板句' : '非监听对象' }
}

let roomInfo = null
try { roomInfo = await jgetRetry(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${roomArg}`) }
catch (e) { console.error(`直播间解析网络失败：${e?.message || e}（api.live.bilibili.com 连接超时/被拦截）`); process.exit(6) }
if (roomInfo?.code !== 0) { console.error(`直播间解析失败 code=${roomInfo?.code} ${roomInfo?.message ?? ''}`); process.exit(6) }
const realRoomId = roomInfo.data?.room_id ?? roomArg

function rowId(r) { return String(r.id_str ?? r.id ?? `${r.timeline}|${r.uid}|${r.text}`) }
function scanRows(rows, via) {
  for (const r of [...(rows || [])].reverse()) {
    const id = rowId(r)
    if (recentIds.has(id)) continue
    const ts = Date.parse(String(r.timeline || '').replace(/-/g, '/'))
    if (ts && Date.now() - ts > 10 * 60 * 1000) { recentIds.add(id); continue }
    const uid = Number(r.uid ?? 0) || 0
    const text = String(r.text ?? '')
    const d = decide(uid, text)
    if (debug) log(`[debug] ${r.timeline} uid=${uid} ${r.nickname}: ${text} -> ${d.hit ? `命中(${d.why})` : `忽略(${d.reason})`}`)
    recentIds.add(id)
    if (d.hit) {
      const key = `${uid}|${text}`
      const last = recentTexts.get(key) || 0
      if (Date.now() - last < 5 * 1000) continue
      recentTexts.set(key, Date.now())
      saveState()
      console.log(`AWAIT_HIT ${JSON.stringify({ uid, uname: String(r.nickname ?? ''), dmid: id, text, why: d.why, via, room: String(realRoomId) })}`)
      process.exit(0)
    }
  }
  saveState()
}

if (args.has('seed')) {
  const h = await jget(`https://api.live.bilibili.com/xlive/web-room/v1/dM/gethistory?roomid=${realRoomId}&room_type=0`)
  for (const r of h?.data?.room ?? []) recentIds.add(rowId(r))
  saveState()
  console.log(`AWAIT_SEEDED ${recentIds.size}`)
  process.exit(0)
}

if (!args.has('no-catchup')) {
  try {
    const h = await jget(`https://api.live.bilibili.com/xlive/web-room/v1/dM/gethistory?roomid=${realRoomId}&room_type=0`)
    scanRows(h?.data?.room ?? [], '补漏')
  } catch (e) { log(`补漏失败（继续）: ${e.message}`) }
}
if (args.has('once')) process.exit(0)

const deadline = Date.now() + timeoutSec * 1000
log(`直播监听：房间 ${realRoomId}（${roomInfo.data?.title ?? ''}）作用域=${scope} operator=${operatorUid} anchor=${anchorUid} 模式=${watchMode} 最长 ${timeoutSec}s`)

if (watchMode === 'poll') {
  let polls = 0
  let lastBeat = Date.now()
  while (Date.now() < deadline) {
    polls += 1
    try {
      const h = await jget(`https://api.live.bilibili.com/xlive/web-room/v1/dM/gethistory?roomid=${realRoomId}&room_type=0`)
      scanRows(h?.data?.room ?? [], '轮询')
      if (Date.now() - lastBeat > 60000) { lastBeat = Date.now(); log(`心跳：轮询 ${polls} 次，暂无命中`) }
    } catch (e) { log(`轮询出错（继续）: ${e.message}`) }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  saveState()
  console.log(`AWAIT_TIMEOUT 轮询 ${polls} 次，${timeoutSec}s 内没有需要回复的弹幕`)
  process.exit(0)
}

// WebSocket 模式（可选）
const MIXIN_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52]
const keyOf = (u) => String(u).slice(String(u).lastIndexOf('/') + 1, String(u).lastIndexOf('.'))
const nav = await jget('https://api.bilibili.com/x/web-interface/nav')
const raw = keyOf(nav?.data?.wbi_img?.img_url ?? '') + keyOf(nav?.data?.wbi_img?.sub_url ?? '')
const mixin = MIXIN_TAB.map((i) => raw[i] ?? '').join('').slice(0, 32)
const wts = Math.round(Date.now() / 1000)
const clean = (v) => String(v).replace(/[!'()*]/g, '')
const qs = Object.keys({ id: realRoomId, type: 0, wts }).sort()
  .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(clean(k === 'wts' ? wts : k === 'id' ? realRoomId : 0))}`).join('&')
const dan = await jget(`https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${qs}&w_rid=${crypto.createHash('md5').update(qs + mixin).digest('hex')}`)
const hosts = dan?.data?.host_list ?? []
if (dan?.code !== 0 || !dan?.data?.token || !hosts.length) {
  console.error(`getDanmuInfo 失败 code=${dan?.code} ${dan?.message ?? ''}`)
  process.exit(6)
}
const enc = new TextEncoder()
function packet(op, str) {
  const b = enc.encode(str)
  const u = new Uint8Array(16 + b.length)
  const dv = new DataView(u.buffer)
  dv.setUint32(0, 16 + b.length); dv.setUint16(4, 16); dv.setUint16(6, 1)
  dv.setUint32(8, op); dv.setUint32(12, 1)
  u.set(b, 16)
  return u
}
function handleFrame(buf) {
  let off = 0
  while (off + 16 <= buf.length) {
    const total = buf.readUInt32BE(off)
    if (total < 16 || off + total > buf.length) break
    const hlen = buf.readUInt16BE(off + 4)
    const ver = buf.readUInt16BE(off + 6)
    const op = buf.readUInt32BE(off + 8)
    const body = buf.subarray(off + hlen, off + total)
    if (ver === 3) { try { handleFrame(zlib.brotliDecompressSync(body)) } catch {} }
    else if (ver === 2) { try { handleFrame(zlib.inflateSync(body)) } catch {} }
    else if (op === 5) {
      try {
        const o = JSON.parse(body.toString('utf8'))
        if (String(o.cmd ?? '').startsWith('DANMU_MSG')) {
          const info = o.info ?? []
          const uid = Number(info[2]?.[0] ?? 0)
          const uname = String(info[2]?.[1] ?? '')
          const text = String(info[1] ?? '')
          const dmid = String(info[0]?.[5] ?? info[9]?.ct ?? '')
          const row = { uid, nickname: uname, text, id_str: dmid, timeline: new Date().toLocaleTimeString('zh-CN', { hour12: false }) }
          const d = decide(uid, text)
          if (debug) log(`[ws] ${uname}(${uid}): ${text} -> ${d.hit ? `命中(${d.why})` : `忽略(${d.reason})`}`)
          if (d.hit) {
            recentIds.add(rowId(row)); recentTexts.set(`${uid}|${text}`, Date.now()); saveState()
            console.log(`AWAIT_HIT ${JSON.stringify({ uid, uname, dmid, text, why: d.why, via: 'ws', room: String(realRoomId) })}`)
            process.exit(0)
          }
        }
      } catch {}
    }
    off += total
  }
}

let hostIdx = 0
let dead = 0
const beat = setInterval(() => log('心跳：WebSocket 监听中'), 60000)
beat.unref?.()
while (Date.now() < deadline) {
  const host = hosts[hostIdx % hosts.length]
  const ms = Math.min(25000, deadline - Date.now())
  const alive = await new Promise((resolve) => {
    let settled = false
    let hb = null
    let timer = null
    let gotFrame = false
    let ws = null
    const done = () => {
      if (settled) return
      settled = true
      if (hb) clearInterval(hb)
      if (timer) clearTimeout(timer)
      try { ws?.close() } catch {}
      resolve(gotFrame)
    }
    try { ws = new WebSocket(`wss://${host.host}:${host.wss_port}/sub`); ws.binaryType = 'arraybuffer' } catch { done(); return }
    hb = setInterval(() => { try { ws.send(packet(2, '[object Object]')) } catch {} }, 30000)
    timer = setTimeout(done, ms)
    ws.addEventListener('open', () => {
      ws.send(packet(7, JSON.stringify({ uid: nav?.data?.mid ?? 0, roomid: Number(realRoomId), protover: 3, platform: 'web', type: 2, key: dan.data.token })))
    })
    ws.addEventListener('message', (ev) => {
      gotFrame = true
      try { handleFrame(Buffer.from(ev.data)) } catch {}
    })
    ws.addEventListener('error', () => {})
    ws.addEventListener('close', done)
  })
  if (alive) dead = 0
  else { dead += 1; hostIdx += 1; if (dead >= 8) { clearInterval(beat); saveState(); console.log('AWAIT_DEAD 连续 8 次连接无数据'); process.exit(0) } }
}
clearInterval(beat)
saveState()
console.log(`AWAIT_TIMEOUT ${timeoutSec}s 内没有需要回复的弹幕`)
process.exit(0)
