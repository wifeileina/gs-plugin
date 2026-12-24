import WebSocket from 'ws'
import { makeGSUidSendMsg, getLatestMsg, setMsg } from '../model/index.js'
import { Version, Config } from './index.js'
import {
  normalizeBotId,
  normalizeTargetId,
  isQQBotAdapter,
  isQQBotMessage,
  isQQBotTargetId,
  shouldForceActiveMessage
} from './MessageBuild.js'

/** 兑换码跨回包去抖合并的静默窗口（毫秒）：窗口内连续到达的兑换码合并为一条发送 */
const GACHA_BATCH_WINDOW = 2000

/** 判断是否应该对该消息启用 legacy 模式 */
function shouldUseLegacy (legacyCfg, scopeGroupId, botSelfId) {
  if (!legacyCfg?.enabled) return false

  const { groups = [], bots = [] } = legacyCfg
  const groupMatch = !scopeGroupId || !groups.length || groups.includes(normalizeTargetId(scopeGroupId))
  const botMatch = !bots.length || bots.includes(normalizeBotId(botSelfId))
  return groupMatch && botMatch
}

/** 目标不可达缓存：普通不可达 30 分钟，明确注销/解散 12 小时（11255） */
const UNREACHABLE_TTL = 30 * 60 * 1000
const GONE_TTL = 12 * 60 * 60 * 1000
const unreachableTargets = new Map()

/** 永久失效：11255 / 资源不存在 / 已注销 */
const GONE_PATTERN = /11255|资源不存在|已注销/
/** 不应重试的错误：永久失效，或「无法获取用户信息」（目标与账号平台不符/已失效） */
const UNREACHABLE_PATTERN = /11255|资源不存在|已注销|无法获取用户信息/

function isTargetGoneError (err) {
  return UNREACHABLE_PATTERN.test(String(err?.message || err || ''))
}

/** 永久失效与临时不可达使用不同缓存时长 */
function unreachableTtlOf (err) {
  return GONE_PATTERN.test(String(err?.message || err || '')) ? GONE_TTL : UNREACHABLE_TTL
}

function targetKeyOf (data) {
  // 账号 + 会话才是完整目标：同一 openid 在不同账号下是否可达并不相同
  return `${normalizeBotId(data?.bot_self_id) || '-'}:${data?.target_type}:${normalizeTargetId(data?.target_id)}`
}

/** QQBot 群聊主动消息无权限（40034105）：探测到后一段时间内改走被动发送 */
const ACTIVE_DENIED_TTL = 30 * 60 * 1000
const activeDeniedTargets = new Map()

function isActiveDeniedError (err) {
  // 40034105「主动消息失败, 无权限」：该群/该应用没有主动推送权限
  return /40034105|主动消息失败/.test(String(err?.message || err || ''))
}

function isActiveDeniedTarget (data) {
  const key = targetKeyOf(data)
  const at = activeDeniedTargets.get(key)
  if (!at) return false
  if (Date.now() - at < ACTIVE_DENIED_TTL) return true
  activeDeniedTargets.delete(key)
  return false
}

/** QQBot「合并转发发送方式」：只有逐条拆发（split）或未配置时才允许强制主动，
 *  merge/image/url/card 依赖被动消息语境，主动发送会不合规或失败 */
function isForwardSplitMode () {
  const mode = Bot.QQBotConfig?.config?.forwardMethod
  return !mode || String(mode).toLowerCase() === 'split'
}

/** 定期清理过期缓存，避免不可达/无权限目标记录长期累积 */
function sweepTargetCaches () {
  const now = Date.now()
  for (const [key, item] of unreachableTargets) {
    if (now - item.at >= item.ttl) unreachableTargets.delete(key)
  }
  for (const [key, at] of activeDeniedTargets) {
    if (now - at >= ACTIVE_DENIED_TTL) activeDeniedTargets.delete(key)
  }
}
setInterval(sweepTargetCaches, 10 * 60 * 1000).unref?.()

/** 取出 target_id 前缀里的账号（如 4015042124:openid 的 4015042124），没有前缀返回空串 */
function botIdPrefixOf (targetId) {
  const [prefix, ...rest] = String(targetId || '').split(':')
  return rest.length ? normalizeBotId(prefix) : ''
}

/** 找一个已登录的 QQBot 账号实例 */
function findQQBotBot () {
  try {
    for (const value of Object.values(Bot)) {
      if (!value || typeof value !== 'object') continue
      if (!value.adapter) continue
      if (typeof value.pickGroup !== 'function' && typeof value.pickFriend !== 'function') continue
      if (isQQBotAdapter(value.adapter)) return value
    }
  } catch (error) {
    logger.debug(`[gs-plugin] 查找 QQBot 账号失败: ${error.message}`)
  }
  return null
}

/** core 指定了引用消息时，在被动回复前插入回复段；主动消息平台不允许引用，直接忽略 */
function prependQuoteReply (sendMsg, quote) {
  if (!Array.isArray(sendMsg)) return false
  const id = quote?.message_id ?? quote?.id
  if (!id) return false
  // 已有回复段时不重复插入（重试会复用同一数组）
  if (sendMsg.some(seg => seg?.type === 'reply' || seg?.type === 'reply_id')) return false
  sendMsg.unshift({ type: 'reply', id: String(id) })
  return true
}

/** 带引用发送（被动/主动都适用）；引用本身失效（消息 id 不存在/无权限）时去掉引用段重发，避免整条回包丢失 */
async function sendWithQuoteFallback (sendFn, sendMsg, quote) {
  const hasQuote = prependQuoteReply(sendMsg, quote)
  try {
    return await sendFn()
  } catch (error) {
    if (!hasQuote) throw error
    sendMsg.shift()
    logger.warn(`[gs-plugin] 引用发送失败，已改为普通发送: ${error.message}`)
    return await sendFn()
  }
}

/** 从各适配器的发送结果里取出真实平台消息 id（单值或数组）；被动占位 id 不能回执给 core */
function pickSentMessageId (ret) {
  const raw = ret?.message_id ?? ret?.id ?? ret?.data?.message_id
  const clean = value => (value && !String(value).startsWith('passive_') ? String(value) : null)
  if (Array.isArray(raw)) {
    const ids = raw.map(clean).filter(Boolean)
    return ids.length ? ids : null
  }
  return clean(raw)
}

/** 仅让 GSUID 的 QQBot 主动消息携带单次 legacy 标记 */
async function sendLegacyQQBotMsg (bot, targetType, targetId, msg, botSelfId) {
  const markdownConfig = Bot.QQBotConfig?.config?.markdown || {}
  const adapters = Array.isArray(Bot.adapter) ? Bot.adapter : []
  const qqBotAdapter = adapters.find(isQQBotAdapter)

  if (!Object.hasOwn(markdownConfig, normalizeBotId(botSelfId)) || !qqBotAdapter) return null

  try {
    if (targetType === 'group') {
      const target = bot.pickGroup(targetId)
      return await qqBotAdapter.sendGroupMsg({ ...target, legacy: true }, msg)
    }

    if (targetType === 'direct') {
      const target = bot.pickFriend(targetId)
      return await qqBotAdapter.sendFriendMsg({ ...target, legacy: true }, msg)
    }
  } catch (error) {
    // 目标已注销/失效，或该群没有主动消息权限时，换普通通道重发也是白费一次请求
    if (isTargetGoneError(error) || isActiveDeniedError(error)) throw error
    logger.warn(`[gs-plugin] QQBot Legacy 主动发送失败，改用普通主动发送: ${error.message}`)
  }

  return null
}

export default class Client {
  constructor ({
    name,
    address,
    reconnectInterval = 5,
    maxReconnectAttempts = 0,
    accessToken,
    uin = Bot.uin,
    closed = false,
    ...other
  }) {
    this.name = name
    this.address = address
    this.reconnectInterval = reconnectInterval
    this.maxReconnectAttempts = maxReconnectAttempts
    this.accessToken = accessToken
    this.uin = Number(uin) || uin
    this.self_id = uin
    this.ws = null
    this.status = 0
    this.closed = closed
    this.other = other
    // 回包按会话串行：兑换码合并、引用上下文都依赖同一会话内的先后顺序
    this.sessionQueue = new Map()
    // 兑换码跨回包合并批次：key -> { ctx, mdList, sendMsg, timer }
    this.gachaBatch = new Map()
    // 通知主人的失败重试定时器，关闭连接时统一清理
    this.masterTimers = new Set()
  }

  reconnectCount = 1
  timer = null
  stopReconnect = false

  /**
   * 回包入队：同一会话内保序，不同会话之间并发。
   * 避免一张大图的上传堵塞其它群/其它私聊的回包。
   */
  enqueueCoreMessage (data) {
    const key = `${data?.target_type}:${normalizeTargetId(data?.target_id)}`
    const prev = this.sessionQueue.get(key) || Promise.resolve()
    const next = prev
      .then(() => this.handleCoreMessage(data))
      .catch(err => logger.error(`[gs-plugin] 处理 GS 消息时出错: ${err.message}`))
    this.sessionQueue.set(key, next)
    next.finally(() => {
      if (this.sessionQueue.get(key) === next) this.sessionQueue.delete(key)
    })
    return next
  }

  async dispatchBuiltMessage (context, sendMsg) {
    const key = targetKeyOf(context?.data)
    const blocked = unreachableTargets.get(key)
    if (blocked) {
      if (Date.now() - blocked.at < blocked.ttl) {
        logger.debug(`[gs-plugin] 跳过不可达目标 ${key}：${blocked.reason}`)
        return
      }
      unreachableTargets.delete(key)
    }

    // 不重试：部分适配器报错时消息实际已发出，重试会导致重复发送
    try {
      await this.sendBuiltMessage(context, sendMsg)
    } catch (err) {
      if (isTargetGoneError(err)) {
        unreachableTargets.set(key, {
          at: Date.now(),
          ttl: unreachableTtlOf(err),
          reason: String(err?.message || err)
        })
        logger.warn(`[gs-plugin] 目标不可达，已暂停发送 ${key}：${err?.message || err}`)
        return
      }
      // 主动消息无权限：记下来，之后该目标改走被动发送
      if (isActiveDeniedError(err)) {
        activeDeniedTargets.set(key, Date.now())
        logger.warn(`[gs-plugin] ${key} 无主动消息权限，${ACTIVE_DENIED_TTL / 60000} 分钟内改为被动发送`)
        return
      }
      throw err
    }
  }

  /** 回执出站消息的平台 id：core 用 recall_message_id 控制帧回写会话记录与撤回。
   *  core 侧用 receive_bytes() 读帧，必须发二进制帧；发文本帧会让它 KeyError: 'bytes' 直接断连 */
  sendRecallReceipt (data, messageId) {
    if (this.ws?.readyState !== 1) return
    try {
      this.ws.send(Buffer.from(JSON.stringify({
        bot_id: this.name,
        bot_self_id: String(data.bot_self_id || ''),
        content: [{
          type: 'recall_message_id',
          data: { echo: String(data.echo), id: messageId }
        }]
      })))
    } catch (error) {
      logger.debug(`[gs-plugin] 发送回执失败: ${error.message}`)
    }
  }

  async sendBuiltMessage (context, sendMsg) {
    const { data, bot, isQQBot, quote } = context
    const messageBuild = Config.messageBuild
    let sendRet, group_id, user_id
    const isGroup = data.target_type === 'group' || data.target_type === 'channel'
    const isDirect = data.target_type === 'direct'

    if (!isGroup && !isDirect) {
      logger.warn(`[gs-plugin] 未知 target_type: ${data.target_type}`)
      return
    }

    const targetId = data.target_id
    // 已探测到该目标没有主动消息权限、或 QQBot 合并转发不是逐条拆发时，压制强制主动
    const activeDenied = isActiveDeniedTarget(data)
    const forceActive = isGroup && isQQBot && !activeDenied && isForwardSplitMode()
      ? shouldForceActiveMessage(messageBuild, data.bot_self_id, targetId)
      : false
    const legacy = shouldUseLegacy(messageBuild.legacyReply, isGroup ? targetId : null, data.bot_self_id)

    // 群聊与私聊只在 pick 方法、无权限跳过、legacy 目标类型上有差异，其余流程共用
    const pickName = isGroup ? 'pickGroup' : 'pickFriend'
    if (typeof bot[pickName] !== 'function') {
      logger.error(`[gs-plugin] bot 对象缺少 ${pickName} 方法`)
      return
    }
    if (isGroup) group_id = targetId
    else user_id = targetId

    const latest = getLatestMsg(targetId)
    // 无主动权限又没有被动回复上下文时，普通发送同样会 40034105，直接跳过避免反复刷日志
    if (isGroup && activeDenied && !(latest && typeof latest.reply === 'function')) {
      logger.debug(`[gs-plugin] 跳过无主动权限且无被动上下文的回包 ${targetKeyOf(data)}`)
      return
    }

    if (!forceActive && latest && typeof latest.reply === 'function') {
      if (latest.e) latest.e.legacy = legacy
      const ret = await sendWithQuoteFallback(() => latest.reply(sendMsg), sendMsg, quote)
      sendRet = { message_id: pickSentMessageId(ret) || `passive_${Date.now()}` }
    } else {
      const useLegacy = isQQBot && legacy && (!isGroup || data.target_type === 'group')
      sendRet = useLegacy
        ? await sendWithQuoteFallback(
          () => sendLegacyQQBotMsg(bot, isGroup ? 'group' : 'direct', targetId, sendMsg, data.bot_self_id),
          sendMsg,
          quote
        )
        : null
      sendRet ||= await sendWithQuoteFallback(
        () => bot[pickName](targetId).sendMsg(sendMsg),
        sendMsg,
        quote
      )
    }

    if (sendRet?.message_id) {
      setMsg({
        message_id: sendRet.message_id,
        time: sendRet.time || Math.floor(Date.now() / 1000),
        seq: sendRet.seq || 0,
        rand: sendRet.rand || 0,
        user_id,
        group_id,
        onebot_id: Math.floor(Math.random() * Math.pow(2, 32)) | 0
      })
    }

    // core 下发帧带回执令牌时，把真实平台消息 id 回执回去（会话管理人工发送 / 出站记录 / 撤回）
    if (data.echo !== undefined && data.echo !== null && data.echo !== '') {
      this.sendRecallReceipt(data, pickSentMessageId(sendRet))
    }
  }

  async handleCoreMessage (data) {
    if (!data || typeof data !== 'object') return
    const latest = getLatestMsg(data.target_id)
    // GSUID 回包不含 bot_self_id 时，使用发起该会话请求的最近事件身份。
    if (!data.bot_self_id && latest?.e?.self_id) data.bot_self_id = String(latest.e.self_id)
    if (!data.bot_adapter && latest?.e?.adapter_id) data.bot_adapter = latest.e.adapter_id
    if (!data.bot_self_id && Array.isArray(data.content) &&
      data.content.some(msg => String(msg?.data ?? '').includes('兑换码'))) {
      logger.warn(`[gs-plugin] 兑换码回包未关联到请求上下文: target_id=${data.target_id}, target_type=${data.target_type}`)
    }

    let bot = Bot[data.bot_self_id] || Bot[normalizeBotId(data.bot_self_id)] || Bot
    // core 主动消息可能把「人格绑定的 bot 账号」与「历史会话目标」拼在一起，
    // 出现 QQBot 账号 + 纯数字 QQ 号的跨平台错配；此时按目标格式回到会话本身的 bot
    if (bot && !isQQBotTargetId(data.target_id) && isQQBotAdapter(bot.adapter)) {
      const sessionSelfId = String(latest?.e?.self_id || '')
      const sessionBot = sessionSelfId && Bot[sessionSelfId]
      if (sessionBot && !isQQBotAdapter(sessionBot.adapter)) {
        logger.warn(
          `[gs-plugin] 回包账号与目标平台不符（${data.bot_self_id} → ${data.target_id}），改用会话 bot ${sessionSelfId}`,
        )
        data.bot_self_id = sessionSelfId
        bot = sessionBot
      }
    }
    // openid 只在签发它的 QQBot 应用内有效：优先用 target_id 前缀里的账号，其次用会话事件来源账号，
    // 最后才任选一个 QQBot 账号；否则会落到 OneBot 上，服务器会报「无法获取用户信息」
    if (isQQBotTargetId(data.target_id)) {
      const prefixBotId = botIdPrefixOf(data.target_id)
      const sessionSelfId = String(latest?.e?.self_id || '')
      const owner = [prefixBotId, sessionSelfId]
        .map(id => (id ? Bot[id] : null))
        .find(item => item && isQQBotAdapter(item.adapter))
      const qqBot = owner || (isQQBotAdapter(bot.adapter) ? null : findQQBotBot())
      if (qqBot && qqBot !== bot) {
        const qqBotId = String(qqBot.uin ?? qqBot.self_id ?? '')
        logger.warn(
          `[gs-plugin] 回包账号与 openid 归属不符（${data.bot_self_id || '未指定'} → ${data.target_id}），改用 QQBot 账号 ${qqBotId}`,
        )
        data.bot_self_id = qqBotId
        data.bot_adapter = 'qqbot'
        bot = qqBot
      }
    }
    if (!bot) {
      logger.error('[gs-plugin] bot 对象无效')
      return
    }

    const isQQBot = isQQBotMessage(data, bot)
    const gachaKey = `${data.bot_self_id}:${data.target_type}:${normalizeTargetId(data.target_id)}`
    const gachaBatch = this.gachaBatch.get(gachaKey)
    const { sendMsg, quote, gachaMdList, isPureGacha } = await makeGSUidSendMsg(data, gachaBatch?.mdList)

    const flushGacha = async () => {
      const batch = this.gachaBatch.get(gachaKey)
      if (!batch) return
      clearTimeout(batch.timer)
      this.gachaBatch.delete(gachaKey)
      await this.dispatchBuiltMessage(batch.ctx, batch.sendMsg)
    }

    if (isPureGacha) {
      // 连续到达的兑换码累积进同一条 markdown，窗口内静默，窗口到才发送
      if (gachaBatch) clearTimeout(gachaBatch.timer)
      const timer = setTimeout(() => {
        flushGacha().catch(err => logger.error(`[gs-plugin] 兑换码合并发送失败: ${err.message}`))
      }, GACHA_BATCH_WINDOW)
      timer.unref?.()
      this.gachaBatch.set(gachaKey, {
        ctx: { data, bot, isQQBot, quote },
        mdList: gachaMdList,
        sendMsg,
        timer
      })
      return
    }

    // 非兑换码回包：先冲刷未发送的兑换码批次，保持顺序
    if (gachaBatch) await flushGacha()
    if (!sendMsg.length) return
    await this.dispatchBuiltMessage({ data, bot, isQQBot, quote }, sendMsg)
  }

  createGSUidWs () {
    if (this.stopReconnect) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    let wsAddress = this.address
    if (this.accessToken) {
      try {
        const urlObj = new URL(wsAddress)
        if (!urlObj.searchParams.has('token')) urlObj.searchParams.set('token', this.accessToken)
        wsAddress = urlObj.toString()
      } catch (error) {
        const hasQuery = wsAddress.includes('?')
        const hasToken = /([?&])token=/.test(wsAddress)
        if (!hasToken) wsAddress += `${hasQuery ? '&' : '?'}token=${encodeURIComponent(this.accessToken)}`
      }
    }
    let ws
    try {
      ws = new WebSocket(wsAddress)
    } catch (error) {
      logger.error(`[gs-plugin] 出错了,可能是ws地址填错了~\nws名字: ${this.name}\n地址: ${this.address}`)
      return
    }
    this.ws = ws

    ws.on('open', () => {
      if (this.ws !== ws) return
      logger.mark(`[gs-plugin] ${this.name} 已连接`)
      // 先切到已连接状态再通知主人，避免通知耗时期间的状态错乱
      const reconnected = this.status == 3 && this.reconnectCount > 1
      const firstConnected = this.status == 0
      this.status = 1
      this.reconnectCount = 1
      if (reconnected && Config.reconnectToMaster) {
        this.sendMasterMsg(`${this.name} 重连成功~`).catch(() => {})
      } else if (firstConnected && Config.firstconnectToMaster) {
        this.sendMasterMsg(`${this.name} 连接成功~`).catch(() => {})
      }
    })

    ws.on('message', event => {
      if (this.ws !== ws) return
      let data
      try {
        data = JSON.parse(event.toString())
      } catch (err) {
        logger.error(`[gs-plugin] 解析 GS 消息失败: ${err.message}`)
        return
      }
      this.enqueueCoreMessage(data)
    })

    ws.on('close', code => {
      if (this.ws !== ws) return
      logger.warn(`[gs-plugin] ${this.name} 连接已关闭`)
      const wasConnected = this.status == 1
      const wasConnecting = this.status == 0
      const notifyDisconnect = !this.stopReconnect && Config.disconnectToMaster && this.reconnectCount == 1 && wasConnected
      const notifyFail = !this.stopReconnect && Config.firstconnectToMaster && this.reconnectCount == 1 && wasConnecting
      this.status = 3
      if (!this.stopReconnect && ((this.reconnectCount < this.maxReconnectAttempts) || this.maxReconnectAttempts <= 0)) {
        if (code === 1005) {
          logger.warn('[gs-plugin] 连接异常,停止重连')
          this.status = 0
        } else {
          logger.warn(`[gs-plugin] ${this.name} 开始尝试重新连接第 ${this.reconnectCount} 次`)
          this.reconnectCount++
          this.timer = setTimeout(() => {
            this.timer = null
            this.createGSUidWs()
          }, this.reconnectInterval * 1000)
          this.timer.unref?.()
        }
      } else {
        this.status = 0
        if (!this.stopReconnect) {
          logger.warn('[gs-plugin] 达到最大重连次数或关闭连接,停止重连')
        }
        this.stopReconnect = false
      }
      if (notifyDisconnect) {
        this.sendMasterMsg(`${this.name} 已断开连接...`).catch(() => {})
      } else if (notifyFail) {
        this.sendMasterMsg(`${this.name} 连接失败...`).catch(() => {})
      }
    })

    ws.on('error', event => {
      if (this.ws !== ws) return
      if (this.stopReconnect) {
        logger.debug(`[gs-plugin] ${this.name} 连接已关闭: ${event?.message || event}`)
        return
      }
      logger.error(`[gs-plugin] ${this.name} 连接失败\n${event}`)
    })
  }

  close () {
    this.stopReconnect = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const batch of this.gachaBatch.values()) clearTimeout(batch.timer)
    this.gachaBatch.clear()
    for (const timer of this.masterTimers) clearInterval(timer)
    this.masterTimers.clear()
    const ws = this.ws
    if (ws) {
      if (ws.readyState === 1) {
        try { ws.close() } catch (error) { logger.debug(`[gs-plugin] 关闭连接失败: ${error.message}`) }
      } else if (ws.readyState === 0) {
        try { ws.terminate() } catch (error) { logger.debug(`[gs-plugin] 终止连接失败: ${error.message}`) }
      }
    }
    this.status = 0
  }

  async sendMasterMsg (msg) {
    const bot = Bot[this.uin] || Bot
    let masterQQ = []
    const master = Version.isTrss ? Config.master[this.uin] : Config.masterQQ
    if (Config.howToMaster > 0) {
      masterQQ.push(master?.[Config.howToMaster - 1])
    } else if (Config.howToMaster == 0) {
      masterQQ.push(...(master || []))
    }
    for (const i of masterQQ) {
      if (!i) continue
      let result
      try {
        result = await bot?.pickFriend?.(i)?.sendMsg?.(msg) || true
      } catch (error) {
        result = true
      }
      if (result) {
        logger.mark(`[gs-plugin] 连接名字:${this.name} 通知主人:${i} 处理完成`)
      } else {
        // 有上限的重试，避免主人长期不可达时定时器永久残留
        let attempts = 0
        const timer = setInterval(async () => {
          attempts++
          if (this.stopReconnect || attempts > 12) {
            clearInterval(timer)
            this.masterTimers.delete(timer)
            if (!result) logger.warn(`[gs-plugin] 连接名字:${this.name} 通知主人:${i} 失败，已停止重试`)
            return
          }
          try {
            result = await bot?.pickFriend?.(i)?.sendMsg?.(msg) || true
          } catch (error) {
            result = true
          }
          if (result) {
            clearInterval(timer)
            this.masterTimers.delete(timer)
            logger.mark(`[gs-plugin] 连接名字:${this.name} 通知主人:${i} 处理完成`)
          }
        }, 5000)
        timer.unref?.()
        this.masterTimers.add(timer)
      }
    }
  }
}
