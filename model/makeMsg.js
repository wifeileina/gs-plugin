import { join } from 'path'
import { Config, Version } from '../components/index.js'
import { isQQBotMessage, normalizeTargetId } from '../components/MessageBuild.js'
import { TMP_DIR } from './tool.js'
import { randomUUID } from 'crypto'
import fs from 'fs'
import fetch from 'node-fetch'

/**
 * 制作gsuid_core上报消息
 * @param {*} e
 * @returns
 */
async function makeGSUidReportMsg (e, botId = 'onebot') {
  let message = []
  let msg = e.message
  // 引用（reply）上报：拉取被引用消息原文，让 AI 能读到引用内容
  let replyId = ''
  let quoted = null
  let appended = false
  const noMsgInclude = Array.isArray(Config.noMsgInclude) ? Config.noMsgInclude : []
  if (e.source) {
    if (e.source.message_id !== undefined && e.source.message_id !== null && e.source.message_id !== '') {
      replyId = String(e.source.message_id)
      // 上报链路里可能已经为同一 replyId 拉过一次被引用消息，有就直接复用
      const cachedQuoted = e._gsuidQuoted
      quoted = (cachedQuoted && Array.isArray(cachedQuoted.message))
        ? cachedQuoted
        : (await fetchSourceMessage(e, replyId)) || e.source
    }
    if (Array.isArray(e.source.images) && e.source.images.length) {
      // Red 协议自带引用图，合并进被引用消息的 message 里统一处理
      const base = (quoted && Array.isArray(quoted.message)) ? quoted.message : []
      if (!base.some(seg => seg?.type === 'image')) {
        quoted = {
          ...(quoted || {}),
          message: base.concat(e.source.images.map(img => ({ type: 'image', data: { url: img.url || img.file } })))
        }
      }
    }
  }
  for (const i of msg) {
    switch (i.type) {
      case 'at':
        message.push({
          type: 'at',
          data: i.qq
        })
        break
      case 'text': {
        // 命中「不转发包含」时返回 null（不可返回 []：空数组为真值，会被当作消息发送，产生空帧）
        const text = i.text ?? ''
        if (noMsgInclude.length > 0 && noMsgInclude.some(item => text.includes(item))) {
          return null
        }
        message.push({
          type: 'text',
          data: i.text
        })
        break
      }
      case 'image': {
        const image = await resolveGSUidImage(i)
        if (image) message.push({ type: 'image', data: image })
        break
      }
      case 'file': {
        const built = await buildGSUidFileFromSeg(e, i, { useEventFile: true })
        if (built) message.push(...built.segs)
        break
      }
      case 'record':
      case 'voice':
      case 'audio': {
        // 语音/视频按协议要求上报 base64:// 形式
        const media = await resolveGSUidMedia(i)
        if (media) message.push({ type: 'record', data: media })
        break
      }
      case 'video': {
        // 优先上报直链：core 据此生成 vid_ 句柄，并按 provider 配置直接投喂多模态模型
        const media = await resolveGSUidVideo(i)
        if (media) message.push({ type: 'video', data: media })
        break
      }
      case 'reply': {
        // 与 e.source 重复引用时只处理一次；否则从 reply 段拉取被引用消息
        const segReplyId = String(i.id ?? i.data?.id ?? i.message_id ?? '')
        if (segReplyId && segReplyId !== replyId) {
          replyId = segReplyId
          const segQuoted = await fetchSourceMessage(e, segReplyId)
          if (segQuoted) {
            await appendReply(message, segReplyId, segQuoted, e)
            appended = true
          }
        }
        break
      }
      case 'node':
      case 'forward':
      case 'forward_msg': {
        // 收到的合并转发：统一展开成结构化 node 段上报
        await appendGSUidNode(message, i, e)
        break
      }
      case 'json':
      case 'card': {
        const cardSegs = buildGSUidCardSegs(i)
        if (cardSegs.length) message.push(...cardSegs)
        break
      }
      default:
        break
    }
  }
  // e.source 引用在此统一组装（若已由 reply 段处理则跳过）
  if (replyId && !appended) {
    await appendReply(message, replyId, quoted, e)
  }
  if (message.length == 0) {
    return false
  }
  let user_pm = 6
  const sender = e.sender || {}
  if (e.isMaster) {
    user_pm = 1
  } else if (e.isGroup) {
    if (sender.role === 'owner') {
      user_pm = 2
    } else if (sender.role === 'admin') {
      user_pm = 3
    }
  }
  const senderInfo = {
    ...sender,
    user_id: String(e.user_id)
  }
  // 部分适配器（OneBot）会把头像/图片 URL 用反引号包裹，统一剥掉
  const avatar = e.avatar || senderInfo.avatar
  if (avatar) senderInfo.avatar = cleanGSUidUrl(avatar)

  const MessageReceive = {
    bot_id: botId,
    bot_self_id: String(e.self_id),
    msg_id: String(e.message_id),
    user_id: String(e.user_id),
    user_pm,
    content: message,
    sender: senderInfo
  }
  if (e.isGroup) {
    MessageReceive.user_type = 'group'
    MessageReceive.group_id = String(e.group_id)
  } else if (e.isGuild) {
    MessageReceive.user_type = 'channel'
    MessageReceive.group_id = String(e.group_id)
  } else {
    MessageReceive.user_type = 'direct'
  }
  return Buffer.from(JSON.stringify(MessageReceive))
}

/**
 * 制作gsuid_core元事件上报消息（戳一戳等平台通知类事件）
 * content 只能放单个 meta-<事件名> 段，混入文本会导致整包走 meta 分发路径而跳过命令触发器
 * @param {string} eventName 事件名，不含 meta- 前缀
 * @param {object} data 事件字段，id 值统一转字符串
 * @param {object} ctx { botId, self_id, user_id, group_id, user_pm, sender }
 */
function makeGSUidMetaReportMsg (eventName, data, ctx = {}) {
  const sender = ctx.sender ? { ...ctx.sender } : {}
  if (sender.avatar) sender.avatar = cleanGSUidUrl(sender.avatar)

  const group_id = ctx.group_id ? String(ctx.group_id) : ''
  const MessageReceive = {
    bot_id: ctx.botId || 'onebot',
    bot_self_id: String(ctx.self_id || ''),
    msg_id: '',
    user_id: String(ctx.user_id || ''),
    user_pm: ctx.user_pm ?? 6,
    content: [{ type: `meta-${eventName}`, data }],
    sender
  }
  if (group_id) {
    MessageReceive.user_type = 'group'
    MessageReceive.group_id = group_id
  } else {
    MessageReceive.user_type = 'direct'
  }
  return Buffer.from(JSON.stringify(MessageReceive))
}

// —— 收到的合并转发展开 ——
const NODE_MAX_DEPTH = 3
const NODE_MARK = '[合并转发]'

function stringifyGSUidId (v) {
  return v === undefined || v === null || v === '' ? '' : String(v)
}

// 转发段里的 url 常被反引号包裹（`` `https://...` ``），去掉首尾反引号再上报
function cleanGSUidUrl (v) {
  if (typeof v !== 'string') return v
  return v.replace(/^`+|`+$/g, '')
}

/** 提取卡片原始数据：兼容 OneBot json 段 { data: "<json字符串>" } 与已展开对象 */
function extractGSUidCardPayload (seg) {
  let payload = seg?.data ?? seg?.json ?? seg?.content ?? seg
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.data === 'string') {
    payload = payload.data
  }
  return payload
}

/** 把卡片数据归一成字典；非法返回 null */
function parseGSUidCard (payload) {
  if (typeof payload === 'string') {
    if (!payload) return null
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  // 兼容 { type: 'json', content: {...} } 包装
  if (payload.type === 'json' && payload.content && typeof payload.content === 'object') {
    return payload.content
  }
  return payload
}

/** 按字段名在嵌套 dict/list 中查找第一个非空字符串 */
function findGSUidCardField (payload, keys, depth = 4) {
  if (depth <= 0) return ''
  if (Array.isArray(payload)) {
    for (const child of payload) {
      const found = findGSUidCardField(child, keys, depth - 1)
      if (found) return found
    }
    return ''
  }
  if (!payload || typeof payload !== 'object') return ''
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  for (const child of Object.values(payload)) {
    const found = findGSUidCardField(child, keys, depth - 1)
    if (found) return found
  }
  return ''
}

/** 卡片正文：prompt/title + desc + url，去重；空卡片回退 [卡片] */
function getGSUidCardText (card) {
  const prompt = typeof card?.prompt === 'string' ? card.prompt.trim() : ''
  const title = findGSUidCardField(card, ['title'])
  const desc = findGSUidCardField(card, ['desc'])
  const url = findGSUidCardField(card, ['jumpUrl', 'qqdocurl'])
  const lines = []
  for (const item of [prompt || title, desc]) {
    if (item && !/^\d+$/.test(item) && !lines.includes(item)) lines.push(item)
  }
  if (url && !lines.some(line => line.includes(url))) lines.push(url)
  return lines.join('\n') || '[卡片]'
}

/** 卡片转 core 段：card 段（结构化内容）+ text 兜底 */
function buildGSUidCardMessageSegs (rawCard) {
  const card = parseGSUidCard(rawCard)
  if (!card) return [{ type: 'text', data: '[卡片]' }]
  return [
    { type: 'card', data: { type: 'json', content: card } },
    { type: 'text', data: getGSUidCardText(card) }
  ]
}

/** 消息里的 json/card 段转 core 段 */
function buildGSUidCardSegs (seg) {
  return buildGSUidCardMessageSegs(extractGSUidCardPayload(seg))
}

/** 按扩展名判断文件是否为图片：core 面板上传只接受图片，非图片文件不提升为 image 段 */
function isImageFileName (name) {
  return /\.(jpe?g|png|gif|webp|bmp|tiff?|svg|ico|heic|heif|avif)$/i.test(String(name || '').trim())
}

/** 文本类文件扩展名：core 的 AI 只能读到 text 段，这类文件需要内联正文 */
const TEXT_FILE_EXT_RE = /\.(txt|md|markdown|json|jsonl|ya?ml|csv|tsv|log|ini|conf|cfg|toml|xml|html?|css|scss|less|js|mjs|cjs|ts|jsx|tsx|py|java|c|cc|cpp|h|hpp|cs|go|rs|rb|php|sh|bash|zsh|ps1|sql|kt|swift|lua|vue|svelte|env|properties|gradle|gitignore)$/i
/** 内联正文上限：避免超长文件把 prompt / WebSocket 帧撑爆 */
const MAX_INLINE_TEXT_BYTES = 64 * 1024

/** 无 NUL 字节即按文本处理（图片等二进制已在前面用魔数排除） */
function isTextBuffer (buffer) {
  if (!buffer || buffer.length === 0) return false
  return !buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)
}

/** 解码文本：优先 UTF-8，替换符过多时回退 GBK（Node 自带 full-icu） */
function decodeTextBuffer (buffer) {
  let buf = buffer
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3)
  let text = buf.toString('utf8')
  const bad = (text.match(/\uFFFD/g) || []).length
  if (bad > 0 && bad / Math.max(text.length, 1) > 0.001) {
    try {
      const gbk = new TextDecoder('gbk').decode(buf)
      if ((gbk.match(/\uFFFD/g) || []).length < bad) text = gbk
    } catch {
      // 运行环境无 GBK 解码器时保持 UTF-8 结果
    }
  }
  return text
}

/**
 * 文本类文件内联为 text 段。
 * core 只把 file 段存为「文件名 + 链接」，不会给 AI 建文件句柄，所以 txt/md 这类
 * 纯文本必须在插件侧把正文补成 text 段，AI 才读得到。
 */
function buildGSUidTextFileSeg (name, buffer) {
  const trimmed = String(name || '').trim()
  if (!TEXT_FILE_EXT_RE.test(trimmed)) return null
  if (!buffer || buffer.length === 0 || buffer.length > MAX_INLINE_TEXT_BYTES) return null
  if (isImageFileName(trimmed) || !isTextBuffer(buffer)) return null
  const content = decodeTextBuffer(buffer).trim()
  if (!content) return null
  return { type: 'text', data: `\n[文件 ${trimmed} 的内容]\n${content}\n` }
}

/** 带超时的 fetch，统一 AbortController 生命周期 */
async function fetchWithTimeout (url, options = {}, timeoutMs = MEDIA_FETCH_TIMEOUT) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** URL 模式下按需补下载文本内容（仅文本扩展名、体积有上限） */
async function tryFetchSmallText (url, limit) {
  try {
    const res = await fetchWithTimeout(url)
    if (!res.ok) return null
    // 响应头已声明超过上限时直接放弃，避免白下载大文件
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > limit) return null
    const buffer = Buffer.from(await res.arrayBuffer())
    return buffer.length > 0 && buffer.length <= limit ? buffer : null
  } catch {
    return null
  }
}

/** 按文件魔数判断 buffer 是否为图片：文件名丢失（如 QQ 回复链退化为 'file'）时的兜底 */
function isImageBuffer (buffer) {
  if (!buffer || buffer.length < 12) return false
  const b = buffer
  // JPEG FF D8 FF / PNG 89 50 4E 47 / GIF 47 49 46 38 / BMP 42 4D
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true
  if (b[0] === 0x42 && b[1] === 0x4d) return true
  const head = b.subarray(0, 12).toString('latin1')
  if (head.startsWith('RIFF') && head.includes('WEBP')) return true
  // TIFF: II*\0 或 MM\0*
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00)) return true
  return false
}

const MEDIA_FETCH_TIMEOUT = 10000

/**
 * 图片段转上报值：http(s)/base64 原样上报；file:// 或本地路径读盘转 base64
 * （参考实现同等处理，避免只带本地路径的图片上报空地址）
 */
async function resolveGSUidImage (seg) {
  const raw = seg?.url || seg?.file || seg?.data?.url || seg?.data?.file || ''
  const value = cleanGSUidUrl(String(raw || '').trim())
  if (!value) return ''
  if (/^(https?:|base64:|data:)/i.test(value)) return value
  let filePath = ''
  if (value.startsWith('file://')) filePath = decodeURIComponent(value.slice(7))
  else if (value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value)) filePath = value
  if (filePath) {
    try {
      const buffer = await fs.promises.readFile(filePath)
      return `base64://${buffer.toString('base64')}`
    } catch (err) {
      logger.debug(`[gs-plugin] 读取本地图片失败: ${err.message}`)
      return ''
    }
  }
  return value
}

/**
 * 把 record/video 段转成上报值。
 * 协议端常只给本地路径（file:// 或绝对路径），此时直接读盘转 base64；否则按 http(s) 下载转 base64。
 * fileUrlEnabled 开启时，带 http(s) 直链的音视频与文件同策略：全量或超阈值时直接上报链接，
 * 由 core 端 RM 惰性拉取，避免大媒体 base64 撑爆 WebSocket 帧。
 * 下载失败时，若是 http(s) 链接则原样返回交给 core 自行拉取，否则放弃该段。
 */
async function resolveGSUidMedia (seg) {
  const value = cleanGSUidUrl(String(segRawValue(seg) || '').trim())
  if (!value) return ''
  if (value.startsWith('base64://')) return value

  let filePath = ''
  if (value.startsWith('file://')) filePath = decodeURIComponent(value.slice(7))
  else if (value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value)) filePath = value

  if (filePath) {
    try {
      const buffer = await fs.promises.readFile(filePath)
      return `base64://${buffer.toString('base64')}`
    } catch (err) {
      logger.debug(`[gs-plugin] 读取本地媒体失败: ${err.message}`)
    }
  }

  if (/^https?:/i.test(value)) {
    if (await shouldReportAsUrl(value)) return value
    try {
      const res = await fetchWithTimeout(value)
      const buffer = Buffer.from(await res.arrayBuffer())
      // 下载后才发现超阈值时同样改走 URL，避免 base64 撑爆 WebSocket 帧
      if (Config.fileUrlEnabled && buffer.length > urlThresholdBytes()) return value
      return `base64://${buffer.toString('base64')}`
    } catch (err) {
      logger.debug(`[gs-plugin] 下载媒体失败: ${err.message}`)
      return value
    }
  }
  return ''
}

/** 取视频段里可直接外发的 http(s) 直链；拿到本地路径或无直链时返回 '' */
function pickGSUidVideoUrl (seg) {
  const value = cleanGSUidUrl(String(segRawValue(seg) || '').trim())
  return /^https?:/i.test(value) ? value : ''
}

/**
 * 视频段转上报值。
 * core 已支持把视频直接交给多模态模型（provider 侧 video_url / 视频内联体积配置），
 * 因此优先上报 http(s) 直链：由 core 侧自行下载或按配置透传，既免去插件下载后 base64
 * 撑爆 WebSocket 帧，也绕开 core 的视频内联体积上限（超限会降级为抽帧）。
 * videoUrlEnabled 关闭、或段里只有本地路径（core 不可达）时，回退原有逻辑内嵌 base64。
 */
async function resolveGSUidVideo (seg) {
  if (Config.videoUrlEnabled) {
    const url = pickGSUidVideoUrl(seg)
    if (url) return url
  }
  return await resolveGSUidMedia(seg)
}

const FILE_URL_HEAD_TIMEOUT = 8000

/** URL 上报的阈值字节数 */
function urlThresholdBytes () {
  return Config.fileUrlThreshold * 1024 * 1024
}

/** 探测远端资源体积；不支持 HEAD 或无 content-length 时返回 0 */
async function probeGSUidFileSize (url) {
  try {
    const res = await fetchWithTimeout(url, { method: 'HEAD' }, FILE_URL_HEAD_TIMEOUT)
    const len = Number(res.headers.get('content-length'))
    return Number.isFinite(len) && len > 0 ? len : 0
  } catch {
    return 0
  }
}

/**
 * URL 模式是否直接上报链接：fileUrlEnabled 且（全量上报或远端体积超阈值）。
 * 音视频与文件段共用这一判断，避免各自维护一份阈值逻辑。
 */
async function shouldReportAsUrl (url) {
  if (!Config.fileUrlEnabled || !/^https?:/i.test(String(url))) return false
  if (Config.fileUrlAlways) return true
  const size = await probeGSUidFileSize(url)
  return size > 0 && size > urlThresholdBytes()
}

/**
 * 向协议端换取文件下载链接。
 * OneBot 收到的文件段通常只带 file_id、不带 url，需按会话类型索取：
 *  - 私聊：get_private_file_url（TRSS 适配器封装为 e.friend.getFileUrl(file_id)）
 *  - 群聊：get_group_file_url（TRSS 适配器封装为 e.group.fs.download(file_id, busid)）
 * 各实现返回结构不一，统一取 url / data.url / data(字符串)。
 */
async function resolveGSUidFileUrl (e, fileId, busid) {
  if (!fileId) return ''
  // 被引用消息的 busid 在段自身，不能用当前事件的 e.file.busid
  const busId = busid ?? e.file?.busid
  const pickUrl = res => {
    if (!res) return ''
    if (typeof res === 'string') return /^https?:/i.test(res) ? res : ''
    return res.url || res.data?.url || (typeof res.data === 'string' ? res.data : '') || ''
  }
  try {
    if (e.isGroup) {
      if (typeof e.group?.fs?.download === 'function') {
        const url = pickUrl(await e.group.fs.download(fileId, busId))
        if (url) return url
      }
    } else if (typeof e.friend?.getFileUrl === 'function') {
      const url = pickUrl(await e.friend.getFileUrl(fileId))
      if (url) return url
    }
    const bot = e.bot || Bot[e.self_id] || Bot
    if (typeof bot?.sendApi === 'function') {
      const res = e.isGroup
        ? await bot.sendApi('get_group_file_url', { group_id: e.group_id, file_id: fileId, busid: busId })
        : await bot.sendApi('get_private_file_url', { user_id: e.user_id, file_id: fileId })
      const url = pickUrl(res)
      if (url) return url
    }
  } catch (err) {
    logger.debug(`[gs-plugin] 换取文件下载链接失败: ${err.message}`)
  }
  return ''
}

/** 从文件段取 file_id（兼容扁平段与 data 嵌套段），不回退到当前事件 */
function getSegFileId (seg) {
  return seg.file_id || seg.fid || seg.data?.file_id || seg.data?.fid || ''
}

/** 从文件段取 busid（引用段的 busid 在自己身上） */
function getSegBusid (seg) {
  return seg.busid ?? seg.data?.busid
}

/** 仅解析被引用文件段的下载直链，用于实验模式的引用正文 */
async function resolveQuotedSegFileUrl (e, seg) {
  const fileId = getSegFileId(seg)
  return fileId ? resolveGSUidFileUrl(e, fileId, getSegBusid(seg)) : ''
}

/** 取段里的原始文件值（flat / data 嵌套两种形状） */
function segRawValue (seg) {
  return seg?.url || seg?.file || seg?.data?.url || seg?.data?.file || ''
}

/**
 * 统一解析文件段的下载链接并构造上报段（顶层消息与引用消息共用）。
 * 协议端多数只给 file_id，需向协议端换取链接；只把 http(s) 值当作直链，
 * 避免把文件名/本地路径误当 URL 去 fetch 导致整段文件丢失。
 * @param {object} e 当前事件
 * @param {object} seg 文件段
 * @param {{useEventFile?: boolean}} opts useEventFile=true 时允许回退到当前事件的 file_id
 * @returns {Promise<{segs: object[], name: string} | null>}
 */
async function buildGSUidFileFromSeg (e, seg, { useEventFile = false } = {}) {
  const rawFile = typeof seg.file === 'string' ? seg.file : seg.data?.file
  const fileId = getSegFileId(seg) || (useEventFile ? (e.file?.file_id || e.file?.fid || '') : '')
  const name = seg.name || seg.file_name || seg.data?.name || seg.filename ||
    (rawFile && !/^https?:/i.test(rawFile) ? rawFile : '') || 'file'

  // 段里自带直链时直接用；否则按 file_id 向协议端换取
  let fileUrl = cleanGSUidUrl(seg.url || seg.data?.url || '')
  if (!fileUrl && rawFile && /^https?:/i.test(rawFile)) fileUrl = cleanGSUidUrl(rawFile)
  if (!fileUrl && fileId) fileUrl = await resolveGSUidFileUrl(e, fileId, getSegBusid(seg) ?? e.file?.busid)
  if (!fileUrl) {
    logger.debug(`[gs-plugin] 文件段缺少可用下载链接，已跳过: name=${name}, file_id=${fileId || '无'}`)
    return null
  }

  const result = await buildGSUidFileSeg(fileUrl, name)
  if (!result?.seg) return null
  const segs = [result.seg]
  // 桥接：core 面板上传只认 http image 段、不认 file 段。
  // 图片文件额外上报一个 http image 段，让 core 的 get_image 能取到图；
  // 原 file 段保留，不影响文件句柄 / AI 读文件。
  if (result.isImage) {
    logger.debug(`[gs-plugin] 图片文件上报 image 段: ${name}`)
    segs.push({ type: 'image', data: fileUrl })
  } else {
    // 非图片：txt/md 等文本文件把正文内联成 text 段，否则 core 的 AI 读不到内容
    const textBuffer = result.buffer || await tryFetchSmallText(fileUrl, MAX_INLINE_TEXT_BYTES)
    const textSeg = buildGSUidTextFileSeg(name, textBuffer)
    if (textSeg) {
      logger.debug(`[gs-plugin] 文本文件上报正文: ${name} (${textBuffer.length}B)`)
      segs.push(textSeg)
    }
  }
  return { segs, name }
}

/**
 * 构造文件上报段。GS 侧按 `名称|值` 解析，值以 http(s) 开头即判定为 URL 模式。
 * URL 开关开启且（全量 / 超阈值）时直接上报链接，否则下载后内嵌 base64。
 */
async function buildGSUidFileSeg (fileUrl, name) {
  const enabled = Config.fileUrlEnabled && /^https?:/i.test(String(fileUrl))
  const urlSeg = { type: 'file', data: `${name}|${fileUrl}` }
  const byName = isImageFileName(name)

  // URL 模式未下载字节，只能按文件名判断是否为图片
  if (await shouldReportAsUrl(fileUrl)) return { seg: urlSeg, isImage: byName }

  try {
    const res = await fetchWithTimeout(fileUrl)
    const buffer = Buffer.from(await res.arrayBuffer())
    // 下载后才发现超阈值时同样改走 URL，避免 base64 撑爆 WebSocket 帧
    if (enabled && buffer.length > urlThresholdBytes()) return { seg: urlSeg, isImage: byName, buffer }
    // 文件名丢失（如 QQ 回复链里退化为 'file'）时，靠文件魔数兜底判断是否为图片
    return { seg: { type: 'file', data: `${name}|${buffer.toString('base64')}` }, isImage: byName || isImageBuffer(buffer), buffer }
  } catch (err) {
    logger.debug(`[gs-plugin] 下载文件失败: ${err.message}`)
    // 下载失败但允许 URL 时退回直接上报链接，避免整段文件丢失
    return enabled ? { seg: urlSeg, isImage: byName } : null
  }
}

function getGSUidForwardId (value) {
  if (typeof value === 'string' || typeof value === 'number') return stringifyGSUidId(value)
  if (!value || typeof value !== 'object') return ''
  return stringifyGSUidId(value.id || value.message_id || value.data?.id || value.data?.message_id)
}

/** 节点内单段转 core 段（内联转发内容，等价参考实现 from_reply 路径） */
async function convertGSUidNodeItem (seg, e) {
  if (!seg || typeof seg !== 'object') return []
  const type = seg.type
  if (type === 'text') {
    const text = seg.text ?? seg.data?.text ?? (typeof seg.data === 'string' ? seg.data : '')
    return typeof text === 'string' && text ? [{ type: 'text', data: text }] : []
  }
  if (type === 'at') {
    const qq = seg.qq ?? seg.data?.qq ?? (typeof seg.data === 'string' ? seg.data : '')
    return [{ type: 'at', data: stringifyGSUidId(qq) }]
  }
  if (type === 'image') {
    const image = await resolveGSUidImage(seg)
    return image ? [{ type: 'image', data: image }] : []
  }
  if (type === 'file') {
    const built = await buildGSUidFileFromSeg(e, seg)
    return built ? built.segs : []
  }
  if (type === 'json' || type === 'card') {
    return buildGSUidCardSegs(seg)
  }
  if (type === 'record' || type === 'voice' || type === 'audio') {
    const media = await resolveGSUidMedia(seg)
    return media ? [{ type: 'record', data: media }] : []
  }
  if (type === 'video') {
    const media = await resolveGSUidVideo(seg)
    return media ? [{ type: 'video', data: media }] : []
  }
  return []
}

/** 展开内联节点载荷（节点数组 / 单个节点包装 / 纯段数组），等价参考实现 Nodes 展平 */
async function flattenGSUidNodesPayload (payload, e, depth, seen) {
  if (depth >= NODE_MAX_DEPTH) return [{ type: 'text', data: NODE_MARK }]
  const items = [{ type: 'text', data: NODE_MARK }]
  const nodes = Array.isArray(payload) ? payload : [payload]
  for (const rawNode of nodes) {
    if (!rawNode || typeof rawNode !== 'object') continue
    let node = rawNode
    if (node.type === 'node' && node.data && typeof node.data === 'object') node = node.data
    const contentValue = node.content ?? node.message ?? node.data ?? node.frame
    const content = Array.isArray(contentValue)
      ? contentValue
      : (typeof contentValue === 'string' ? [{ type: 'text', text: contentValue }] : null)
    const nickname = node.sender?.nickname || node.name || ''
    if (nickname) items.push({ type: 'text', data: `${nickname}:` })
    if (content) {
      items.push(...await chainToNodeItems(content, e, depth, seen))
    } else {
      items.push(...await convertGSUidNodeItem(node, e))
    }
  }
  return items
}

/** 展开节点内容链：嵌套转发按 id 拉取并补标记，嵌套节点递归展开 */
async function chainToNodeItems (chain, e, depth, seen) {
  const items = []
  for (const item of chain) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'forward' || item.type === 'forward_msg') {
      items.push({ type: 'text', data: NODE_MARK })
      const forwardId = getGSUidForwardId(item) || getGSUidForwardId(item.data)
      items.push(...await fetchGSUidForwardItems(e, forwardId, depth + 1, seen))
      continue
    }
    if (item.type === 'node') {
      items.push(...await flattenGSUidNodesPayload(item.data ?? item, e, depth + 1, seen))
      continue
    }
    items.push(...await convertGSUidNodeItem(item, e))
  }
  return items
}

/** OneBot 转发消息字典节点内容转 core 段（等价参考实现 _ob_dict_segs_to_gs） */
async function convertGSUidForwardDictSegs (segs, e, depth, seen) {
  const items = []
  for (const seg of segs) {
    if (!seg || typeof seg !== 'object') continue
    const typ = seg.type ?? ''
    const rawData = seg.data
    const data = rawData && typeof rawData === 'object' && !Array.isArray(rawData)
      ? rawData
      : (rawData !== undefined ? rawData : seg)
    if (typ === 'text') {
      const text = typeof data === 'string'
        ? data
        : (data.text ?? (typeof data.data === 'string' ? data.data : undefined))
      if (text !== undefined && text !== null) items.push({ type: 'text', data: String(text) })
    } else if (typ === 'image') {
      const url = typeof data === 'string' ? data : (data.url ?? data.file ?? '')
      if (url) items.push({ type: 'image', data: stringifyGSUidId(cleanGSUidUrl(String(url))) })
    } else if (typ === 'at') {
      const qq = typeof data === 'string' ? data : (data.qq ?? data.user_id ?? '')
      if (qq !== '') items.push({ type: 'at', data: stringifyGSUidId(qq) })
    } else if (typ === 'json' || typ === 'card') {
      const raw = data && typeof data === 'object' && !Array.isArray(data) && data.data !== undefined
        ? data.data
        : data
      items.push(...buildGSUidCardMessageSegs(raw))
    } else if (typ === 'forward' || typ === 'forward_msg') {
      items.push({ type: 'text', data: NODE_MARK })
      const fid = getGSUidForwardId(data)
      if (fid) items.push(...await fetchGSUidForwardItems(e, fid, depth + 1, seen))
    } else if (typ === 'file') {
      const url = typeof data === 'string' ? data : (data.url || data.file || '')
      if (url) {
        const name = (typeof data === 'object' && (data.name || data.file_name || data.filename)) || 'file'
        items.push({ type: 'file', data: `${name}|${cleanGSUidUrl(String(url))}` })
      }
    } else if (typ === 'record' || typ === 'voice' || typ === 'audio') {
      const synthetic = typeof data === 'object'
        ? { url: data.url, file: data.file, data }
        : { file: data }
      const media = await resolveGSUidMedia(synthetic)
      if (media) items.push({ type: 'record', data: media })
    } else if (typ === 'video') {
      const synthetic = typeof data === 'object'
        ? { url: data.url, file: data.file, data }
        : { file: data }
      const media = await resolveGSUidVideo(synthetic)
      if (media) items.push({ type: 'video', data: media })
    }
  }
  return items
}

/** 解析 OneBot get_forward_msg 返回的节点列表（等价参考实现 _parse_ob_forward） */
async function parseGSUidForward (raw, e, depth, seen) {
  let messages
  if (Array.isArray(raw)) {
    messages = raw
  } else if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.messages)) messages = raw.messages
    else if (Array.isArray(raw.data?.messages)) messages = raw.data.messages
    else if (Array.isArray(raw.data)) messages = raw.data
  }
  if (!Array.isArray(messages)) return [{ type: 'text', data: NODE_MARK }]
  const items = []
  for (const entry of messages) {
    if (!entry || typeof entry !== 'object') continue
    let payload = entry
    if (entry.type === 'node' && entry.data && typeof entry.data === 'object') payload = entry.data
    const nickname = payload.sender?.nickname || payload.name || ''
    if (nickname) items.push({ type: 'text', data: `${nickname}:` })
    const content = payload.content !== undefined ? payload.content : payload.message
    if (typeof content === 'string' && content) {
      items.push({ type: 'text', data: content })
    } else if (Array.isArray(content)) {
      items.push(...await convertGSUidForwardDictSegs(content, e, depth, seen))
    }
  }
  return items.length ? items : [{ type: 'text', data: NODE_MARK }]
}

/** 按合并转发 id 拉取节点内容（等价参考实现 _fetch_forward_items，兼容 message_id / id 两种参数） */
async function fetchGSUidForwardItems (e, forwardId, depth = 0, seen = new Set()) {
  if (!forwardId || depth >= NODE_MAX_DEPTH || seen.has(forwardId)) return [{ type: 'text', data: NODE_MARK }]
  seen.add(forwardId)
  const bot = e?.bot || Bot[e?.self_id] || Bot
  if (typeof bot?.sendApi !== 'function') return [{ type: 'text', data: NODE_MARK }]
  let response
  try {
    response = await bot.sendApi('get_forward_msg', { message_id: forwardId })
  } catch (firstErr) {
    try {
      // 兼容协议端使用 id 参数
      response = await bot.sendApi('get_forward_msg', { id: forwardId })
    } catch (secondErr) {
      logger.warn(`[gs-plugin] 拉取合并转发失败: ${secondErr?.message || secondErr}`)
      return [{ type: 'text', data: NODE_MARK }]
    }
  }
  return await parseGSUidForward(response, e, depth, seen)
}

/** 把转发段并入上报内容：统一输出结构化 node 段（等价参考实现 Forward/Node/Nodes 处理） */
async function appendGSUidNode (message, seg, e) {
  const type = seg?.type
  const payload = seg?.data ?? seg
  let items = []
  if (type === 'forward' || type === 'forward_msg') {
    const forwardId = getGSUidForwardId(seg) || getGSUidForwardId(payload)
    if (forwardId) {
      items = await fetchGSUidForwardItems(e, forwardId, 0, new Set())
    } else if (Array.isArray(payload) || Array.isArray(payload?.content) || Array.isArray(payload?.message)) {
      items = await flattenGSUidNodesPayload(payload, e, 0, new Set())
    } else {
      items = [{ type: 'text', data: NODE_MARK }]
    }
  } else {
    items = await flattenGSUidNodesPayload(payload, e, 0, new Set())
  }
  if (!items.length) items = [{ type: 'text', data: NODE_MARK }]
  message.push({ type: 'node', data: items })
}

// —— 引用（reply）上报：让 AI 能读到被引用内容 ——
function getReplyText (reply) {
  if (!reply || typeof reply !== 'object') return ''
  if (reply.text || reply.message_str) return String(reply.text || reply.message_str)
  if (typeof reply.message === 'string') return reply.message.replace(/\[CQ:[^\]]+\]/g, '').trim()
  if (Array.isArray(reply.message)) {
    return reply.message
      .filter(item => item?.type === 'text')
      .map(item => item.text || item.data?.text || item.data?.content || (typeof item.data === 'string' ? item.data : ''))
      .join('')
  }
  if (typeof reply.raw_message === 'string') return reply.raw_message.replace(/\[CQ:[^\]]+\]/g, '').trim()
  return ''
}

/**
 * 解析被引用消息的发送者昵称，供 AI 识别引用来源。
 * 协议里 reply 段没有承载被引用者的字段，只能把昵称拼进正文。
 * 群聊优先用群名片（card），其次昵称；都取不到时退回 QQ 号。
 */
function resolveQuotedSenderName (quoted, e) {
  const sender = quoted?.sender || {}
  const source = e?.source || {}
  const sourceSender = source.sender || {}
  const name = sender.card || sender.nickname || sender.name ||
    sourceSender.card || sourceSender.nickname || sourceSender.name ||
    source.nickname || source.name || ''
  const uid = sender.user_id || sourceSender.user_id || source.user_id || ''
  return { name: String(name || '').trim(), uid: uid === '' || uid == null ? '' : String(uid) }
}

/** 拉取被引用消息对象，兼容 getMsg / sendApi(get_msg) */
async function fetchSourceMessage (e, id) {
  try {
    const bot = Bot[e.self_id] || Bot
    const response = typeof bot?.getMsg === 'function'
      ? await bot.getMsg(id)
      : typeof bot?.sendApi === 'function'
        ? (await bot.sendApi('get_msg', { message_id: id }))
        : null
    const data = response?.data || response
    if (Array.isArray(data?.message) || typeof data?.message === 'string' || typeof data?.raw_message === 'string') {
      return data
    }
    return null
  } catch (err) {
    logger.debug(`[gs-plugin] 获取被引用消息 ${id} 失败: ${err.message}`)
    return null
  }
}

/** 合并转发引用预览：文字原样、媒体/卡片折叠成占位标签（等价参考实现 _node_preview） */
function buildGSUidNodePreview (items) {
  const lines = [NODE_MARK]
  for (const item of items) {
    if (item?.type === 'text' && item.data !== undefined && item.data !== null) {
      const text = String(item.data).trim()
      if (text) lines.push(text)
    } else if (item?.type === 'image') {
      lines.push('[图片]')
    } else if (item?.type === 'record') {
      lines.push('[语音]')
    } else if (item?.type === 'video') {
      lines.push('[视频]')
    } else if (item?.type === 'file') {
      lines.push('[文件]')
    } else if (item?.type === 'card') {
      lines.push('[卡片]')
    }
  }
  return lines.join('\n')
}

/** 按官方方式上报引用：reply 段带被引用正文，reply_id 段带原消息 id，并展开被引用消息里的图片/合并转发 */
async function appendReply (message, replyId, quoted, e) {
  if (replyId != null && replyId !== '') message.push({ type: 'reply_id', data: String(replyId) })

  // 按归一化地址去重，避免同一张图重复上报
  const normImage = v => cleanGSUidUrl(String(v || '').trim())
  const seenImages = new Set()
  for (const seg of message) {
    if (seg?.type === 'image' && seg.data) seenImages.add(normImage(seg.data))
  }

  const quotedMsg = Array.isArray(quoted?.message) ? quoted.message : []
  let replyText = getReplyText(quoted)
  // 被引用媒体的上报方式：
  //  - 默认：作为独立媒体段上报，视频/语音/文件能正常显示；
  //  - 实验性功能（Config.experimental）：语音/文件改写为引用正文里的直链，不产生对应句柄
  //    （避免模型误用 read_handle 报「句柄不存在」）。
  //  视频例外：始终作为独立 video 段上报，让 core 生成真实 vid_ 句柄，read_video 才真正读得到；
  //  实验性模式下只在引用正文补一句文字提示（原先伪造 core 的「视频ID:」标签并不产生句柄）。
  const useLinkMode = Config.experimental === true
  const mediaLines = []
  const quotedNodes = []
  for (const seg of quotedMsg) {
    const type = seg?.type
    const mediaUrl = cleanGSUidUrl(seg.url || seg.file || seg.data?.url || seg.data?.file || '')
    if (type === 'image') {
      const img = seg.url || seg.file || seg.data?.url || seg.data?.file
      if (img && !seenImages.has(normImage(img))) {
        const image = await resolveGSUidImage(seg)
        if (image && !seenImages.has(normImage(image))) {
          message.push({ type: 'image', data: image })
          seenImages.add(normImage(img))
          seenImages.add(normImage(image))
        }
      }
    } else if (type === 'record' || type === 'voice' || type === 'audio') {
      if (useLinkMode) {
        if (mediaUrl) mediaLines.push(`音频链接: ${mediaUrl}`)
      } else {
        const media = await resolveGSUidMedia(seg)
        if (media) message.push({ type: 'record', data: media })
      }
    } else if (type === 'video') {
      // 始终上报独立 video 段：core 据此生成 vid_ 句柄，才能把视频交给多模态模型；
      // 有直链时优先报直链，由 core 侧下载或透传
      const media = await resolveGSUidVideo(seg)
      if (media) message.push({ type: 'video', data: media })
      if (useLinkMode && (media || mediaUrl)) mediaLines.push('[引用含视频]')
    } else if (type === 'file') {
      const fileName = seg.name || seg.data?.name || seg.filename || 'file'
      if (useLinkMode) {
        // 直链缺失时同样尝试按 file_id 换取，实验模式也能拿到链接
        const link = /^https?:/i.test(mediaUrl) ? mediaUrl : await resolveQuotedSegFileUrl(e, seg)
        if (link) mediaLines.push(`文件链接: ${fileName} ${link}`)
      } else {
        // 被引用的文件段通常只带 file_id，必须走一次换取，否则整段丢失
        const built = await buildGSUidFileFromSeg(e, seg)
        if (built) message.push(...built.segs)
      }
    } else if (type === 'json' || type === 'card') {
      // 引用卡片不单独发 card 段，正文文本并入 reply
      const card = parseGSUidCard(extractGSUidCardPayload(seg))
      if (card) {
        const cardText = getGSUidCardText(card)
        if (cardText && !replyText.includes(cardText)) {
          replyText = (!replyText || replyText === '[卡片]') ? cardText : `${replyText}\n${cardText}`
        }
      }
    } else if (type === 'forward' || type === 'forward_msg' || type === 'node') {
      const payload = seg.data ?? seg
      let items
      if (type === 'node') {
        items = await flattenGSUidNodesPayload(payload, e, 0, new Set())
      } else {
        const forwardId = getGSUidForwardId(seg) || getGSUidForwardId(payload)
        const direct = payload?.content || payload?.message
        if (forwardId) {
          items = await fetchGSUidForwardItems(e, forwardId, 0, new Set())
        } else if (Array.isArray(direct)) {
          items = await flattenGSUidNodesPayload(direct, e, 0, new Set())
        } else {
          items = [{ type: 'text', data: NODE_MARK }]
        }
      }
      if (items.length) quotedNodes.push({ type: 'node', data: items })
    }
  }

  // 引用里含合并转发时把摘要写进引用正文（等价参考实现）
  if (quotedNodes.length) {
    const firstItems = Array.isArray(quotedNodes[0].data) ? quotedNodes[0].data : []
    const preview = firstItems.length ? buildGSUidNodePreview(firstItems) : NODE_MARK
    if (!replyText || !replyText.includes(NODE_MARK)) {
      replyText = !replyText ? preview : `${NODE_MARK}\n${replyText}`
    }
  }

  // 实验性模式下媒体直链并入引用正文；默认模式 mediaLines 为空。
  const finalReplyText = mediaLines.length ? [replyText, ...mediaLines].filter(Boolean).join('\n') : replyText
  const { name: quotedName, uid: quotedUid } = resolveQuotedSenderName(quoted, e)
  const selfId = String(e?.self_id ?? '')
  const isSelfQuote = !!selfId && !!quotedUid && String(quotedUid) === selfId
  // 引用 bot 自己的消息：补一个 at(bot) 段让 core 置 is_tome（该段不进正文/at_list，
  // 对用户不可见），配合 has_reply 触发 core 的 quoted_tome（"引用了你的上一条"）语义。
  if (isSelfQuote) message.push({ type: 'at', data: selfId })
  // 实验性2（默认关闭）：引用时在正文前加 [引用 昵称]，让 AI 知道原话出自谁。
  // 关闭时保持纯原文，交给 core 消解「引用对象」。
  let replyPrefix = ''
  if (Config.experimental2 === true) {
    if (quotedName || quotedUid) replyPrefix = `[引用 ${quotedName || quotedUid}] `
  }
  if (finalReplyText) {
    message.push({ type: 'reply', data: `${replyPrefix}${finalReplyText}` })
  } else if (replyPrefix) {
    // 被引用内容为空（如纯图片消息）时，仅保留来源标注
    message.push({ type: 'reply', data: replyPrefix.trim() })
  }
  if (quotedNodes.length) message.push(...quotedNodes)
}

const CODE_RE = /^兑换码[:：]\s*(.+?)\s*$/
const REWARD_RE = /^奖励[:：]\s*(.+?)\s*$/
const EXPIRY_RE = /^(有效期.*)$/

function tryBuildGachacodeMarkdown (content) {
  if (typeof content !== 'string' || !content.includes('兑换码')) return null

  const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const entries = []
  let index = 0

  while (index < lines.length) {
    const codeMatch = lines[index].match(CODE_RE)
    if (!codeMatch) {
      index++
      continue
    }

    const code = codeMatch[1].trim()
    let reward = ''
    let expiry = ''
    let nextIndex = index + 1

    while (nextIndex < lines.length && !CODE_RE.test(lines[nextIndex])) {
      const rewardMatch = lines[nextIndex].match(REWARD_RE)
      const expiryMatch = lines[nextIndex].match(EXPIRY_RE)
      if (rewardMatch) reward = rewardMatch[1].trim()
      else if (expiryMatch) expiry = expiryMatch[1].trim()
      nextIndex++
    }

    entries.push({ code, reward, expiry })
    index = nextIndex
  }

  if (!entries.length) return null

  return entries.map(({ code, reward, expiry }) => {
    // QQBot 的代码块需在标题、围栏和奖励行之间保留空行。
    const formattedReward = reward.replaceAll('*', '×')
    const fenceInfo = expiry || '长期'
    return `##兑换码：\n\n>奖励: ${formattedReward}\n\n\`\`\`${fenceInfo}\n\n${code}\n\n\`\`\``
  }).join('\n\n')
}

/** 按魔数识别音频格式后缀：QQBot 用 ffmpeg 按内容识别，OneBot 等依赖扩展名决定转码 */
function sniffAudioExt (buffer) {
  if (buffer.length < 12) return '.mp3'
  const head = buffer.subarray(0, 12).toString('latin1')
  if (head.startsWith('#!SILK') || head.includes('SKIP') || head.startsWith('#!AMR')) return '.silk'
  if (head.startsWith('OggS')) return '.ogg'
  if (head.startsWith('ID3') || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return '.mp3'
  if (head.startsWith('RIFF') && head.includes('WAVE')) return '.wav'
  if (head.includes('ftyp')) return '.m4a'
  return '.mp3'
}

/** 按魔数识别视频格式后缀，默认 mp4 */
function sniffVideoExt (buffer) {
  if (buffer.length < 12) return '.mp4'
  const head = buffer.subarray(0, 12).toString('latin1')
  if (head.startsWith('RIFF') && head.includes('AVI')) return '.avi'
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return '.webm'
  if (head.startsWith('FLV')) return '.flv'
  if (head.startsWith('OggS')) return '.ogv'
  return '.mp4'
}

/**
 * 制作gsuid发送消息
 * @param {*} data
 */
async function makeGSUidSendMsg (data, prevGachaMdList) {
  const content = Array.isArray(data?.content) ? data.content : []
  let quote = null
  const bot = Bot[data?.bot_self_id] || Bot
  const replyIdData = content.find(s => s?.type === 'reply_id')?.data
  const gachaMdList = Array.isArray(prevGachaMdList) ? [...prevGachaMdList] : []
  const sendMsg = []
  // GSUID 回包缺 bot_self_id 时，openid 目标也能兜底识别为 QQBot（用于兑换码 Markdown）
  const isQQBot = isQQBotMessage(data, bot)
  if (content.length === 0) {
    return { sendMsg, quote, gachaMdList, isPureGacha: false }
  }
  if (String(content[0]?.type || '').startsWith('log')) {
    logger.info(content[0].data)
  } else {
    let target = data.target_type == 'direct' ? 'pickFriend' : 'pickGroup'
    for (const msg of content) {
      switch (msg?.type) {
        case 'image': {
          let imageData = typeof msg.data === 'string' ? msg.data : String(msg.data ?? '')
          if (!/^(http|base64|link)/.test(imageData)) {
            imageData = 'base64://' + imageData
          }
          if (imageData.startsWith('link://')) {
            imageData = imageData.replace('link://', '')
            if (!imageData.startsWith('http')) {
              imageData = 'http://' + imageData
            }
          }
          if (imageData) sendMsg.push(segment.image(imageData))
          break
        }
        case 'text': {
          // 兑换码：先收集不发送，循环结束后合并为一条 Markdown 统一发送
          const gachaMarkdown = isQQBot
            ? tryBuildGachacodeMarkdown(String(msg.data))
            : null

          if (gachaMarkdown) {
            gachaMdList.push(gachaMarkdown)
            break
          }
          sendMsg.push(msg.data)
          break
        }
        case 'at':
          sendMsg.push(segment.at(Number(msg.data) || String(msg.data)))
          break
        case 'reply':
        case 'reply_id': {
          // GS 可能回 reply_id（原消息 id）或 reply（引用文字），优先用 reply_id 作为引用
          const rid = String(replyIdData || msg.data || '').trim()
          // reply_id 段一定是消息 id（QQBot 为 ROBOT1.0_xxx 形式）；reply 段可能是引用文字，按格式判断
          const fromReplyIdSegment = Boolean(replyIdData) || msg.type === 'reply_id'
          const quotedId = fromReplyIdSegment
            ? (rid && !/\s/.test(rid) ? rid : null)
            : (/^\d+$/.test(rid) || /^[0-9a-f]{16,}$/i.test(rid) ? rid : null)
          if (quotedId) {
            let fetched = await bot.getMsg?.(quotedId)
            if (!fetched) fetched = (await bot[target]?.getChatHistory?.(quotedId, 1))?.[0]
            quote = fetched || quote || null
            // 平台没有反查接口（如 QQBot）时仍保留 id，发送侧可以直接用它引用
            quote ||= { message_id: quotedId }
          }
          break
        }
        case 'file': {
          const raw = String(msg.data ?? '')
          const sep = raw.indexOf('|')
          const buffer = Buffer.from(sep >= 0 ? raw.slice(sep + 1) : raw, 'base64')
          const name = sep >= 0 ? raw.slice(0, sep) : 'file'
          const target = data.target_type === 'group' || data.target_type === 'channel'
            ? bot.pickGroup?.(data.target_id)
            : bot.pickFriend?.(data.target_id)
          if (target && typeof target.sendFile === 'function') {
            await target.sendFile(buffer, name)
          } else {
            // QQBot 等适配器：绕过 SDK 发送器，直接调用 QQ 文件上传 API 确保文件名正确
            const sdk = bot.sdk
            if (sdk?.request) {
              try {
                const fileData = buffer.toString('base64')
                const targetId = normalizeTargetId(data.target_id)
                const apiType = data.target_type === 'direct' ? 'users' : 'groups'
                const uploadRet = await sdk.request.post(`/v2/${apiType}/${targetId}/files`, {
                  file_name: name,
                  file_type: 4,
                  file_data: fileData,
                  srv_send_msg: false
                })
                const fileInfo = uploadRet?.data?.file_info
                if (fileInfo) {
                  // 直接发送文件消息，绕过 SDK 发送器
                  await sdk.request.post(`/v2/${apiType}/${targetId}/messages`, {
                    msg_type: 7,
                    media: { file_info: fileInfo },
                    msg_id: data.msg_id || '',
                    msg_seq: data.msg_seq || 1
                  })
                  logger.debug(`[gs-plugin] QQBot 文件直传成功: ${name}`)
                }
              } catch (err) {
                logger.error(`[gs-plugin] QQBot 文件直传失败: ${err.message}`)
                // 回退：写入临时文件走 segment.file
                const tmpPath = join(TMP_DIR, `${randomUUID()}_${name}`)
                await fs.promises.writeFile(tmpPath, buffer)
                sendMsg.push(segment.file(tmpPath, name))
              }
            } else {
              // 回退
              const tmpPath = join(TMP_DIR, `${randomUUID()}_${name}`)
              await fs.promises.writeFile(tmpPath, buffer)
              sendMsg.push(segment.file(tmpPath, name))
            }
          }
          break
        }
        case 'record':
        case 'voice':
        case 'audio': {
          const file = msg.data
          if (file === undefined || file === null || file === '') break
          // GSCore 语音段通常为 base64:// 或 http(s) 链接，base64 落盘为临时文件走后端转码
          if (typeof file === 'string' && /^https?:\/\//.test(file)) {
            sendMsg.push(segment.record(file))
          } else {
            const base64 = String(file).startsWith('base64://')
              ? String(file).slice(9)
              : String(file)
            const buffer = Buffer.from(base64, 'base64')
            const tmpPath = join(TMP_DIR, `${randomUUID()}${sniffAudioExt(buffer)}`)
            await fs.promises.writeFile(tmpPath, buffer)
            sendMsg.push(segment.record(tmpPath))
          }
          break
        }
        case 'video': {
          const file = msg.data
          if (file === undefined || file === null || file === '') break
          // GSCore 视频段为 base64:// 或 http(s) 链接，base64 落盘为临时文件后交给后端发送
          if (typeof file === 'string' && /^https?:\/\//.test(file)) {
            sendMsg.push(segment.video(file))
          } else {
            const base64 = String(file).startsWith('base64://')
              ? String(file).slice(9)
              : String(file)
            const buffer = Buffer.from(base64, 'base64')
            const tmpPath = join(TMP_DIR, `${randomUUID()}${sniffVideoExt(buffer)}`)
            await fs.promises.writeFile(tmpPath, buffer)
            sendMsg.push(segment.video(tmpPath))
          }
          break
        }
        case 'node': {
          const nodeSub = Array.isArray(msg.data) ? msg.data : [msg.data]
          // QQBot 下先把 node 内子段当普通 content 复用构建：若全部是兑换码则合并成一条 markdown 发送
          if (isQQBot) {
            const nodeSend = await makeGSUidSendMsg({
              content: nodeSub,
              target_type: data.target_type,
              target_id: data.target_id,
              bot_self_id: data.bot_self_id
            })
            if (nodeSend.isPureGacha) {
              sendMsg.push(...nodeSend.sendMsg)
              break
            }
          }
          let arr = []
          for (const i of nodeSub) {
            const { sendMsg: message } = await makeGSUidSendMsg({
              content: [i],
              target_type: data.target_type,
              target_id: data.target_id,
              bot_self_id: data.bot_self_id
            })
            arr.push({
              message,
              nickname: '小助手',
              user_id: 2854196310
            })
          }
          sendMsg.push(await bot[target]?.(data.target_id)?.makeForwardMsg?.(arr) || { type: 'node', data: arr })
          break
        }
        case 'template_markdown': {
          const markdown_parms = []
          const para = msg.data?.para || {}
          for (const key in para) {
            markdown_parms.push({ key, values: [para[key]] })
          }
          const md = { custom_template_id: msg.data?.template_id, params: markdown_parms }
          sendMsg.push(toMD(md))
          break
        }
        case 'buttons':
          sendMsg.push(toGSButton(msg.data))
          break
        case 'markdown': {
          const markdownContent = typeof msg.data === 'string'
            ? msg.data
            : msg.data?.content
          const markdown = isQQBot
            ? tryBuildGachacodeMarkdown(markdownContent)
            : null

          if (markdown) {
            gachaMdList.push(markdown)
            break
          }
          if (msg.data !== undefined && msg.data !== null) sendMsg.push(toMD(msg.data))
          break
        }
        default:
          break
      }
    }
    // 把分散的兑换码合并为一条 Markdown 统一发送
    if (gachaMdList.length) {
      sendMsg.push(toMD(gachaMdList.join('\n\n')))
    }
  }
  return {
    sendMsg,
    quote,
    gachaMdList,
    isPureGacha: sendMsg.length === 1 && gachaMdList.length > 0
  }
}

function toMD (data) {
  if (Version.isTrss) {
    return segment.markdown(data)
  } else {
    return {
      type: 'markdown',
      ...data
    }
  }
}

function toGSButton (rawButtons) {
  // 如果值均为Button，则按照预先设定行列发送（例如Nonebot2-qq为默认两个按钮一行）
  let rows = Array.isArray(rawButtons) ? rawButtons : []
  if (!rows.every(i => Array.isArray(i))) {
    // 每行2个；不修改入参，避免污染原始消息对象
    const grouped = []
    for (let i = 0; i < rows.length; i += 2) {
      grouped.push(rows.slice(i, i + 2))
    }
    rows = grouped
  }
  const buttons = []
  for (const rawButton of rows) {
    const button = []
    for (const i of rawButton) {
      const action = {
        0: 'link',
        1: 'callback',
        2: 'input'
      }[i.action] || 'input'
      const permission = {
        0: i.specify_user_ids,
        1: 'admin'
      }[i.permisson] || null
      button.push({
        text: i.text,
        [action]: i.data,
        clicked_text: i.pressed_text,
        send: i.enter,
        permission
      })
    }
    buttons.push(button)
  }
  if (Version.isTrss) {
    return segment.button(...buttons)
  } else {
    return Bot.Button(buttons)
  }
}

export {
  makeGSUidReportMsg,
  makeGSUidMetaReportMsg,
  makeGSUidSendMsg
}
