import Client from './Client.js'
import { Config, Version } from './index.js'
import { getUser_id } from '../model/index.js'
import { isQQBotAdapter, normalizeBotId } from './MessageBuild.js'
import _ from 'lodash'

let sendSocketList = []
let allSocketList = []

const adapterName = {
  qg_: {
    name: 'QQGuild',
    user_like: 'qg_%',
    group_like: 'qg_%',
    gsBotId: 'qqguild'
  },
  wx_: {
    name: 'WeChat',
    user_like: 'wx_%',
    group_like: 'wx_%'
  },
  wxi: {
    name: 'WeChat',
    user_like: 'wxid_%',
    group_like: '%@chatroom'
  },
  mv_: {
    name: 'mysVilla',
    user_like: 'mv_%',
    group_like: 'mv_%',
    gsBotId: 'villa'
  },
  ko_: {
    name: 'KOOK',
    user_like: 'ko_%',
    group_like: 'ko_%',
    gsBotId: 'kook'
  },
  tg_: {
    name: 'Telegram',
    user_like: 'tg_%',
    group_like: 'tg_%',
    gsBotId: 'telegram'
  },
  dc_: {
    name: 'Discord',
    user_like: 'dc_%',
    group_like: 'dc_%',
    gsBotId: 'discord'
  },
  std: {
    name: 'stdin',
    user_like: 'std%',
    group_like: 'std%'
  }
}

/** QQBot 的 id 形状：应用 ID 以 selfId 开头，频道侧为 qg_ 前缀 */
function getQQBotAdapter (selfId) {
  return {
    name: 'QQBot',
    user_like: [selfId + '%', 'qg_%'],
    group_like: [selfId + '%', 'qg_%'],
    gsBotId: 'qqgroup'
  }
}

/** QQBot 应用 ID 号段兜底判断：实例尚未登录、拿不到真实适配器时才用 */
function isQQBotLikeId (selfId) {
  if (!selfId) return false
  return (/^(2854|3889|401)/.test(selfId) && selfId.length === 10) ||
    (!Version.isTrss && selfId.startsWith('1020') && selfId.length === 9)
}

/**
 * 用运行中的 Bot 实例解析协议端，返回 gs 侧的 adapter 描述。
 * 实例可能挂在 Bot 根或 Bot.bots 上，uin 可能带 bot 前缀，逐一尝试。
 * 返回 null 表示尚未登录/找不到实例，交由调用方走前缀表与号段兜底。
 */
function resolveGSUidAdapter (uin, selfId) {
  const candidates = [uin, selfId, normalizeBotId(uin), normalizeBotId(selfId)]
  for (const id of candidates) {
    if (!id || id === 'all') continue
    const realAdapter = (Bot?.[id] || Bot?.bots?.[id])?.adapter
    if (!realAdapter) continue
    if (isQQBotAdapter(realAdapter)) return getQQBotAdapter(selfId)
    const realName = String(realAdapter.name || realAdapter.id || '')
    const known = Object.values(adapterName)
      .find(item => item.name.toLowerCase() === realName.toLowerCase())
    return known || { name: realName }
  }
  return null
}

/**
 * 获取当前已连接的所有 BOT 列表（含协议端信息）
 * 返回 [{ label, value }] 格式，供 Guoba 下拉选择使用
 */
function getBotList () {
  const list = []
  try {
    if (typeof Bot !== 'undefined' && Bot.uin && Bot.uin.length > 0) {
      for (const botId of Bot.uin) {
        const bot = Bot.bots?.[botId]
        const adapterName = bot?.adapter?.name || bot?.adapter?.id || ''
        const label = adapterName ? `${botId} (${adapterName})` : String(botId)
        list.push({ label, value: String(botId) })
      }
    }
  } catch (e) {
    logger.warn('[gs-plugin] 获取BOT列表失败:', e)
  }
  return list
}

/**
 * 为一个服务器创建所有启用 bot 的 WebSocket 连接
 */
async function _createBotConnections (server) {
  let enabledBots
  if (Array.isArray(server.enabledBots)) {
    enabledBots = server.enabledBots
  } else {
    enabledBots = Config.enabledBots
  }
  if (!enabledBots || enabledBots.length === 0) {
    logger.mark(`[gs-plugin] ${server.name} 未配置启用的BOT，跳过连接`)
    return
  }
  for (const botId of enabledBots) {
    const data = _.cloneDeep(server)
    const str = String(botId)
    data.uin = botId
    data.rawName = server.name
    if (botId !== 'all') {
      data.name = `${server.name}(${str.slice(0, 4)}...${str.slice(-2)})`
    }
    await createWebSocket(data)
  }
}

async function createWebSocket (data) {
  if (typeof data.close != 'undefined' && typeof data.closed == 'undefined') {
    data.closed = data.close
    delete data.close
  }

  // enabled 字段：false 时跳过连接
  if (data.enabled === false || data.closed) return

  // uin 由调用方保证已提供，此处做防御性检查
  if (!data.uin || data.uin === '') {
    logger.warn(`[gs-plugin] ${data.name} 未绑定BOT账号(uin为空)，跳过连接`)
    return
  }

  data.rawName = data.rawName || data.name
  const client = new Client(data)

  // self_id 可能是别名或带 bot 前缀，先解析成协议端真实 id，再决定平台
  if (typeof client.self_id === 'string') {
    client.self_id = await getUser_id({ user_id: client.self_id })
  }
  const selfId = String(client.self_id)
  // 判定优先级：运行中实例的真实适配器 → uin 前缀表 → QQBot 号段兜底
  client.adapter = resolveGSUidAdapter(client.uin, selfId) ||
    adapterName[String(client.uin).slice(0, 3)] ||
    (isQQBotLikeId(selfId) ? getQQBotAdapter(selfId) : null)
  // 同名连接已存在时先关闭旧实例，避免重建连接时留下僵尸 WebSocket
  for (const existing of allSocketList) {
    if (existing.name === client.name) {
      try { existing.close() } catch (e) { logger.debug(`[gs-plugin] 关闭旧连接失败: ${e.message}`) }
    }
  }
  setAllSocketList(client)
  sendSocketList = sendSocketList.filter(i => i.name != client.name)
  if (data.address == 'gs_address') return
  if (data.closed) return

  if (!await checkVersion(data)) return
  client.createGSUidWs()
  sendSocketList.push(client)
}

function setAllSocketList (data) {
  allSocketList = allSocketList.filter(i => i.name != data.name)
  allSocketList.push(data)
}

async function checkVersion (data) {
  // uin 为 'all' 时跳过版本检查，允许转发所有 BOT 的消息
  if (data.uin === 'all') return true
  if (Version.isTrss) {
    if (!data.uin) {
      logger.warn(`[gs-plugin] ${data.name} 缺少配置项uin 请删除连接后重新#gs添加连接`)
      return false
    }
  } else if (Bot.uin == '88888') {
    if (!data.uin) {
      logger.warn(`[gs-plugin] ${data.name} 缺少配置项uin 请删除连接后重新#gs添加连接`)
      return false
    }
  }
  return true
}

async function modifyWebSocket (target) {
  switch (target.type) {
    case 'add':
    case 'open':
      await _createBotConnections(target.data)
      break
    case 'del':
    case 'close':
      for (const i of allSocketList) {
        const reg = new RegExp(`^${_.escapeRegExp(target.data.name)}(\\\(.{1,6}\\\))?$`)
        if (i.name === target.data.name || reg.test(i.name)) {
          i.close()
        }
      }
      break
    default:
  }
}

function clearWebSocket () {
  for (const i of allSocketList) {
    i.close()
  }
}

async function initWebSocket () {
  // 插件总开关检查
  if (Config.pluginEnabled === false) {
    logger.mark('[gs-plugin] 插件已关闭，跳过初始化连接')
    return
  }
  for (const server of Config.servers) {
    await _createBotConnections(server)
  }
}

/**
 * 指令控制：开启对 Core 的连接（运行时生效，不写入配置）
 */
async function enableGSUid () {
  clearWebSocket()
  sendSocketList = []
  for (const server of Config.servers) {
    await _createBotConnections(server)
  }
  logger.mark(`[gs-plugin] 已开启，当前连接 ${sendSocketList.length} 个`)
}

/**
 * 指令控制：关闭对 Core 的连接（运行时生效，不写入配置）
 */
function disableGSUid () {
  clearWebSocket()
  sendSocketList = []
  logger.mark('[gs-plugin] 已关闭，已断开所有 Core 连接')
}

export {
  initWebSocket,
  clearWebSocket,
  modifyWebSocket,
  enableGSUid,
  disableGSUid,
  allSocketList,
  setAllSocketList,
  sendSocketList,
  createWebSocket,
  getBotList
}