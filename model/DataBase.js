import { Config } from '../components/index.js'
import { normalizeTargetId } from '../components/MessageBuild.js'
import {
  saveMessage_id,
  existSQL,
  findUser_id,
  saveUser_id,
  findGroup_id,
  saveGroup_id
} from './db/index.js'

const LATEST_MSG_TTL_SEC = 5 * 60
const latestMsg = new Map()

/** 旧对象版本按 id 取值，兼容未归一化的目标 id（如带 bot 前缀） */
function lookupLatestMsg (id) {
  const keys = [String(id)]
  const normalized = normalizeTargetId(id)
  if (normalized && normalized !== keys[0]) keys.push(normalized)
  for (const key of keys) {
    const data = latestMsg.get(key)
    if (!data) continue
    if (typeof data.time !== 'number' || Math.floor(Date.now() / 1000) - data.time >= LATEST_MSG_TTL_SEC) {
      latestMsg.delete(key)
      continue
    }
    return data
  }
  return null
}

async function setMsg (value) {
  if (Array.isArray(value.message_id)) {
    value.message_id = value.message_id[0];
  }
  if (!value.seq) value.seq = Date.now();
  if (!value.rand) value.rand = Math.floor(Math.random() * 1000000);
  if (existSQL) {
    await saveMessage_id(value);
  } else {
    const EX = Config.msgStoreTime;
    if (EX > 0) {
      const payload = JSON.stringify(value)
      const keys = new Set([value.onebot_id || value.message_id, value.message_id])
      await Promise.all([...keys]
        .filter(key => key !== undefined && key !== null && key !== '')
        .map(key => redis.set(`Yz:gs-plugin:msg:${key}`, payload, { EX })))
    }
  }
}

function getLatestMsg (id) {
  if (id === undefined || id === null || id === '') return null
  return lookupLatestMsg(id)
}

function setLatestMsg (id, data) {
  if (id === undefined || id === null || id === '') return
  const key = String(id)
  // 写满阈值时清理过期项，避免长期运行内存持续累积
  if (!latestMsg.has(key) && latestMsg.size >= 2000) {
    const now = Math.floor(Date.now() / 1000)
    for (const [itemKey, item] of latestMsg) {
      if (typeof item?.time !== 'number' || now - item.time >= LATEST_MSG_TTL_SEC) {
        latestMsg.delete(itemKey)
      }
    }
  }
  latestMsg.set(key, data)
}

// 定时清理会话上下文，避免长期运行后仅存过期条目
setInterval(() => {
  const now = Math.floor(Date.now() / 1000)
  for (const [key, data] of latestMsg) {
    if (typeof data?.time !== 'number' || now - data.time >= LATEST_MSG_TTL_SEC) {
      latestMsg.delete(key)
    }
  }
}, 60 * 1000).unref?.()

const ID_CACHE_TTL = 10 * 60 * 1000
const ID_CACHE_MAX = 5000

/**
 * 为 id 映射表建立读缓存与并发去重：
 * 协议端非数字 id（openid 等）每条消息都要查一次库，缓存后可显著减少 SQLite 查询，
 * 同一用户并发首条消息也只会插入一次记录。
 */
function createIdResolver ({ field, find, save }) {
  const cache = new Map()
  const pending = new Map()

  function readCache (key) {
    const hit = cache.get(key)
    if (!hit) return undefined
    if (Date.now() - hit.at > ID_CACHE_TTL) {
      cache.delete(key)
      return undefined
    }
    // 刷新 LRU 顺序
    cache.delete(key)
    cache.set(key, hit)
    return hit.value
  }

  function writeCache (key, value) {
    if (cache.size >= ID_CACHE_MAX) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, { value, at: Date.now() })
  }

  return async function resolve (where) {
    if (where[field]) {
      if (!isNaN(Number(where[field]))) {
        return Number(where[field])
      }
      const raw = String(where[field])
      where[field] = raw
      // 带 custom 复合条件时结果不只取决于 id，不走缓存
      if (where.custom !== undefined) {
        let data = await find(where)
        if (!data) data = await save(raw)
        return Number(data?.custom) || data?.id
      }
      const cached = readCache(raw)
      if (cached !== undefined) return cached
      const pendingKey = raw
      if (pending.has(pendingKey)) return pending.get(pendingKey)
      const task = (async () => {
        let data = await find(where)
        if (!data) data = await save(raw)
        const id = Number(data?.custom) || data?.id
        if (id !== undefined && id !== null) writeCache(raw, id)
        return id
      })()
      const tracked = task.finally(() => { pending.delete(pendingKey) })
      pending.set(pendingKey, tracked)
      return tracked
    }
    let data = await find(where)
    if (!data) return where.custom || where.id
    return data[field]
  }
}

const resolveUserId = createIdResolver({ field: 'user_id', find: findUser_id, save: saveUser_id })
const resolveGroupId = createIdResolver({ field: 'group_id', find: findGroup_id, save: saveGroup_id })

async function getUser_id (where) {
  return resolveUserId(where)
}

async function getGroup_id (where) {
  return resolveGroupId(where)
}

export {
  setMsg,
  getLatestMsg,
  setLatestMsg,
  getUser_id,
  getGroup_id
}
