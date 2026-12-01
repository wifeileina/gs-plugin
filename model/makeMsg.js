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
  if (e.source) {
    replyId = String(e.source.message_id)
    // 上报链路里可能已经为同一 replyId 拉过一次被引用消息，有就直接复用
    const cachedQuoted = e._gsuidQuoted
    quoted = (cachedQuoted && Array.isArray(cachedQuoted.message))
      ? cachedQuoted
      : (await fetchSourceMessage(e, replyId)) || e.source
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
      case 'text':
        // 命中「不转发包含」时返回 null（不可返回 []：空数组为真值，会被当作消息发送，产生空帧）
        if (Array.isArray(Config.noMsgInclude) && Config.noMsgInclude.length > 0) {
          if (Config.noMsgInclude.some(item => i.text.includes(item))) {
            return null
          }
        }
        message.push({
          type: 'text',
          data: i.text
        })
        break
      case 'image':
        message.push({
          type: 'image',
          data: cleanGSUidUrl(i.url)
        })
        break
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
        // 收到的合并转发：开关开启时展开节点上报，关闭时跳过
        if (Config.mergeForward !== false) {
          await appendGSUidNode(message, i.data ?? i, e)
        }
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
  if (e.isMaster) {
    user_pm = 1
  } else if (e.isGroup) {
    if (e.sender.role === 'owner') {
      user_pm = 2
    } else if (e.sender.role === 'admin') {
      user_pm = 3
    }
  }
  const senderInfo = {
    ...e.sender,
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

/**
 * 卡片消息（QQ 分享卡片）拍平成 text 段：core 只认 text/image，原始 json 段会被丢弃。
 * 取 meta 里第一个对象（news / detail_1 / music 等），提取标题、描述、跳转链接与预览图。
 */
function buildGSUidCardSegs (seg) {
  let payload = seg?.data ?? seg?.json ?? seg?.content ?? seg
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return []
    }
  }
  if (!payload || typeof payload !== 'object') return []

  const metaGroup = payload.meta && typeof payload.meta === 'object' ? payload.meta : null
  const meta = metaGroup
    ? (Object.values(metaGroup).find(value => value && typeof value === 'object') || null)
    : null
  const source = meta || payload

  const title = String(source.title || payload.prompt || '').trim()
  const desc = String(source.desc || source.content || '').trim()
  const tag = String(source.tag || '').trim()
  const url = cleanGSUidUrl(source.jumpUrl || source.qqdocurl || source.url || '')
  const preview = cleanGSUidUrl(source.preview || source.icon || '')

  if (!title && !desc && !url) return []

  const lines = [`[${tag ? `卡片 ${tag}` : '卡片'}]${title ? ` ${title}` : ''}`]
  if (desc && desc !== title) lines.push(desc)
  if (url) lines.push(`链接: ${url}`)

  const segs = [{ type: 'text', data: `\n${lines.join('\n')}\n` }]
  if (/^https?:/i.test(preview)) segs.push({ type: 'image', data: preview })
  return segs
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

/** OneBot：按合并转发 id 拉取节点内容 */
async function fetchGSUidForwardItems (e, forwardId, depth, seen) {
  if (!forwardId || depth >= NODE_MAX_DEPTH || seen.has(forwardId)) return [{ type: 'text', data: NODE_MARK }]
  seen.add(forwardId)
  try {
    const bot = e?.bot || Bot[e?.self_id] || Bot
    if (typeof bot?.sendApi !== 'function') throw new Error('当前实例不支持 sendApi')
    const response = await bot.sendApi('get_forward_msg', { message_id: forwardId })
    const messages = Array.isArray(response)
      ? response
      : response?.data?.messages || response?.messages || response?.data
    if (!Array.isArray(messages)) return [{ type: 'text', data: NODE_MARK }]
    return flattenGSUidForwardItems(e, messages, depth + 1, seen)
  } catch (_) {
    return [{ type: 'text', data: NODE_MARK }]
  }
}

/**
 * 递归展平转发内容为 gs 段。
 * 兼容三种结构：原生 node(data 为节点数组)、命名节点({sender/user_id,nickname,message})、纯段。
 */
async function expandGSUidNode (result, node, e, depth, seen) {
  if (Array.isArray(node)) {
    for (const el of node) await expandGSUidNode(result, el, e, depth, seen)
    return
  }
  if (!node || typeof node !== 'object') return

  const nickname = node.sender?.nickname || node.name || ''
  const inner = node.type === 'node' ? (node.data ?? node) : node

// 内联可展开的子内容：content / message / data
  const childArray = Array.isArray(inner)
    ? inner
    : [inner?.content, inner?.message, inner?.data, inner?.frame].find(v => Array.isArray(v))

  if (childArray) {
    if (nickname) result.push({ type: 'text', data: `${nickname}:` })
    const innerForwardId = ['forward', 'forward_msg'].includes(node.type)
      ? (getGSUidForwardId(node) || getGSUidForwardId(inner))
      : ''
    // 嵌套转发无内联内容时按 id 拉取
    if (innerForwardId && childArray.length === 0) {
      result.push({ type: 'text', data: NODE_MARK })
      result.push(...await fetchGSUidForwardItems(e, innerForwardId, depth, seen))
      return
    }
    await expandGSUidNode(result, childArray, e, depth, seen)
    return
  }

  // 叶子段
  const leaf = inner ?? node
  const t = node.type || leaf.type
  if (t === 'text') {
    const text = leaf.text ?? leaf.data?.text ?? leaf.data
    if (typeof text === 'string' && text) result.push({ type: 'text', data: text })
  } else if (t === 'image') {
    const image = cleanGSUidUrl(leaf.url || leaf.file || leaf.data?.url || leaf.data?.file)
    if (image) result.push({ type: 'image', data: stringifyGSUidId(image) })
  } else if (t === 'at') {
    result.push({ type: 'at', data: stringifyGSUidId(leaf.qq || leaf.data?.qq || leaf.data) })
  } else if (t === 'file') {
    const file = cleanGSUidUrl(leaf.url || leaf.file || leaf.data?.url || leaf.data?.file)
    if (file) result.push({ type: 'file', data: `file|${file}` })
  } else if (t === 'record' || t === 'voice' || t === 'audio') {
    const rec = await resolveGSUidMedia(leaf)
    if (rec) result.push({ type: 'record', data: rec })
  } else if (t === 'video') {
    const vid = await resolveGSUidVideo(leaf)
    if (vid) result.push({ type: 'video', data: vid })
  }
}

/** 递归展平转发节点为 gs 消息段 */
async function flattenGSUidForwardItems (e, items, depth, seen) {
  const result = []
  await expandGSUidNode(result, items, e, depth, seen)
  return result
}

/** 把转发段并入上报内容：优先内联展开，内联为空时按 id 拉取，输出 gs {type:'node',data} */
async function appendGSUidNode (message, node, e) {
  const items = []
  await expandGSUidNode(items, node, e, 0, new Set())
  if (!items.length) {
    const forwardId = getGSUidForwardId(node)
    if (forwardId) {
      items.push({ type: 'text', data: NODE_MARK })
      items.push(...await fetchGSUidForwardItems(e, forwardId, 0, new Set()))
    }
  }
  if (!items.length) return
  // 平铺开启（默认）：按仅文字开关平铺；平铺关闭：回退 node 原样上报
  pushFlatOrNode(message, items)
}

/** 合并转发展开结果的统一上报：平铺或回退 node（由 mergeForwardFlatten / mergeForwardTextOnly 决定） */
function pushFlatOrNode (message, items) {
  if (Config.mergeForwardFlatten) {
    message.push(...(Config.mergeForwardTextOnly ? items.filter(s => s.type === 'text') : items))
  } else {
    message.push({ type: 'node', data: items })
  }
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

/** 按官方方式上报引用：reply 段带被引用正文，reply_id 段带原消息 id，并展开被引用消息里的图片/合并转发 */
async function appendReply (message, replyId, quoted, e) {
  if (replyId != null && replyId !== '') message.push({ type: 'reply_id', data: String(replyId) })

  // 被引用图片可能已由上层 message.js 注入，按归一化 URL 去重，避免同一张图前后各上报一次
  const normImage = v => cleanGSUidUrl(String(v || '').trim())
  const seenImages = new Set()
  for (const seg of message) {
    if (seg?.type === 'image' && seg.data) seenImages.add(normImage(seg.data))
  }

  const quotedMsg = Array.isArray(quoted?.message) ? quoted.message : []
  // 被引用媒体的上报方式：
  //  - 默认：作为独立媒体段上报，视频/语音/文件能正常显示；
  //  - 实验性功能（Config.experimental）：语音/文件改写为引用正文里的直链，不产生对应句柄
  //    （避免模型误用 read_handle 报「句柄不存在」）。
  //  视频例外：始终作为独立 video 段上报，让 core 生成真实 vid_ 句柄，read_video 才真正读得到；
  //  实验性模式下只在引用正文补一句文字提示（原先伪造 core 的「视频ID:」标签并不产生句柄）。
  const useLinkMode = Config.experimental === true
  const mediaLines = []
  for (const seg of quotedMsg) {
    const type = seg?.type
    const mediaUrl = cleanGSUidUrl(seg.url || seg.file || seg.data?.url || seg.data?.file || '')
    if (type === 'image') {
      const img = seg.url || seg.file || seg.data?.url || seg.data?.file
      if (img && !seenImages.has(normImage(img))) {
        message.push({ type: 'image', data: normImage(img) })
        seenImages.add(normImage(img))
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
    }
  }

  // 引用里也可能是 node 段（OneBot v11 常见），三种段名都要认
  const forward = quotedMsg.find(item =>
    item?.type === 'forward' || item?.type === 'forward_msg' || item?.type === 'node')
  let nodeItems = []
  if (forward) {
    const payload = forward.data ?? forward
    const direct = payload.content || payload.message
    nodeItems = Array.isArray(direct)
      ? await flattenGSUidForwardItems(e, direct, 0, new Set())
      : await fetchGSUidForwardItems(e, getGSUidForwardId(payload), 0, new Set())
  }

  const quotedText = getReplyText(quoted)
  // 引用正文只上报被引用消息原文：core 侧会自行加 "--- 引用消息 ---" 标题，
  // 并用原文匹配出「引用对象」；合并转发预览同样交给 core（由 event.node 生成），
  // 不再拼进引用正文，避免破坏 core 的原文匹配。
  // 实验性模式下媒体直链并入引用正文；默认模式 mediaLines 为空。
  const replyText = mediaLines.length ? [quotedText, ...mediaLines].filter(Boolean).join('\n') : quotedText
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
  if (replyText) {
    message.push({ type: 'reply', data: `${replyPrefix}${replyText}` })
  } else if (replyPrefix) {
    // 被引用内容为空（如纯图片消息）时，仅保留来源标注
    message.push({ type: 'reply', data: replyPrefix.trim() })
  }
  if (nodeItems.length) {
    // 引用里的转发图片必须作为独立 image 段：mergeForwardTextOnly 平铺会把它们过滤掉，
    // 结果 AI 只看得到转发里的文字，看不到图片。
    const rest = []
    for (const seg of nodeItems) {
      if (seg?.type === 'image' && seg.data) {
        if (!seenImages.has(normImage(seg.data))) {
          message.push(seg)
          seenImages.add(normImage(seg.data))
        }
        continue
      }
      rest.push(seg)
    }
    if (rest.length) pushFlatOrNode(message, rest)
  }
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
  let content = data.content; let quote = null; let bot = Bot[data.bot_self_id] || Bot
  const replyIdData = (Array.isArray(content) ? content : []).find(s => s?.type === 'reply_id')?.data
  const gachaMdList = Array.isArray(prevGachaMdList) ? [...prevGachaMdList] : []
  const sendMsg = []
  // GSUID 回包缺 bot_self_id 时，openid 目标也能兜底识别为 QQBot（用于兑换码 Markdown）
  const isQQBot = isQQBotMessage(data, bot)
  if (content[0].type.startsWith('log')) {
    logger.info(content[0].data)
  } else {
    let target = data.target_type == 'direct' ? 'pickFriend' : 'pickGroup'
    for (const msg of content) {
      switch (msg.type) {
        case 'image':
          if (!/^(http|base64|link)/.test(msg.data)) {
            msg.data = 'base64://' + msg.data
          }
          if (msg.data.startsWith('link://')) {
            msg.data = msg.data.replace('link://', '')
            if (!msg.data.startsWith('http')) {
              msg.data = 'http://' + msg.data
            }
          }
          sendMsg.push(segment.image(msg.data))
          break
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
          quote = await bot.getMsg?.(quotedId) || await bot[target].getChatHistory?.(quotedId, 1)?.[0] || quote || null
          // 平台没有反查接口（如 QQBot）时仍保留 id，发送侧可以直接用它引用
          quote ||= { message_id: quotedId }
        }
        break
      }
        case 'file':{
          let file = msg.data.split('|')
          let buffer = Buffer.from(file[1], 'base64')
          let name = file[0]
          const target = data.target_type === 'group' || data.target_type === 'channel'
            ? bot.pickGroup(data.target_id)
            : bot.pickFriend(data.target_id)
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
            const nodeSend = await makeGSUidSendMsg({ content: nodeSub, target_type: data.target_type, target_id: data.target_id })
            if (nodeSend.isPureGacha) {
              sendMsg.push(...nodeSend.sendMsg)
              break
            }
          }
          let arr = []
          for (const i of nodeSub) {
            const { sendMsg: message } = await makeGSUidSendMsg({ content: [i], target_type: data.target_type, target_id: data.target_id })
            arr.push({
              message,
              nickname: '小助手',
              user_id: 2854196310
            })
          }
          sendMsg.push(await bot[target](data.target_id).makeForwardMsg?.(arr) || { type: 'node', data: arr })
          break
        }
        case 'template_markdown':{
          const markdown_parms = []
          for (const key in msg.data.para) {
            markdown_parms.push({ key, values: [msg.data.para[key]] })
          }
          const md = { custom_template_id: msg.data.template_id, params: markdown_parms }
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
          sendMsg.push(toMD(msg.data))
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
  if (!rawButtons.every(i => Array.isArray(i))) {
    rawButtons = rawButtons.reduce((acc, cur, i) => {
      // 每行2个
      if (i % 2 == 0) {
        if (i < rawButtons.length - 1) {
          acc.push([cur, rawButtons[i + 1]])
        } else {
          acc.push([cur])
        }
      }
      return acc
    }, [])
  }
  const buttons = []
  for (const rawButton of rawButtons) {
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
