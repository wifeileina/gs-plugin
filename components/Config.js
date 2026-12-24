import YAML from 'yaml'
import chokidar from 'chokidar'
import fs from 'node:fs'
import YamlReader from './YamlReader.js'
import cfg from '../../../lib/config/config.js'
import _ from 'lodash'
import { modifyWebSocket, initWebSocket, clearWebSocket } from './WebSocket.js'
import { normalizeMessageBuild } from './MessageBuild.js'

const Path = process.cwd()
const Plugin_Name = 'gs-plugin'
const Plugin_Path = `${Path}/plugins/${Plugin_Name}`

class Config {
  constructor () {
    this.config = {}
    this.oldConfig = {}
    this.watcher = { config: {}, defSet: {} }
    this.initCfg()
  }

  initCfg () {
    const path = `${Plugin_Path}/config/config/`
    const pathDef = `${Plugin_Path}/config/default_config/`
    fs.mkdirSync(path, { recursive: true })

    const files = fs.readdirSync(pathDef).filter(file => file.endsWith('.yaml'))
    for (const file of files) {
      const configFile = `${path}${file}`
      if (!fs.existsSync(configFile)) {
        fs.copyFileSync(`${pathDef}${file}`, configFile)
      }

      // 用户配置一旦创建便只由用户或配置入口修改，更新模板不能覆盖它。
      // 新增字段由 getDefOrConfig() 在运行时从默认配置提供回退值。
      // 先加载并建立快照再监听，避免首次改配置时把全部字段误判为变更。
      this.getYaml('config', file.replace('.yaml', ''))
    }
  }

  get bot () {
    return cfg.bot
  }

  get masterQQ () {
    return cfg.masterQQ
  }

  get master () {
    return cfg.master
  }

  get blackGroup () {
    return cfg.getOther().blackGroup
  }

  get whiteGroup () {
    return cfg.getOther().whiteGroup
  }

  get blackUser () {
    return cfg.getOther().blackUser
  }

  get blackQQ () {
    return cfg.getOther().blackQQ
  }

  get onlyReplyAt () {
    return this.getVal('gs-config', 'onlyReplyAt')
  }

  get gsuidBotPrefix () {
    return this.getVal('gs-config', 'gsuidBotPrefix') || {}
  }

  get gsuidPrefixIgnore () {
    const list = this.getVal('gs-config', 'gsuidPrefixIgnore')
    return Array.isArray(list) ? list : []
  }

  get servers () {
    return this.getVal('gs-config', 'servers')
  }

  get noMsgStart () {
    return this.getVal('gs-config', 'noMsgStart')
  }

  get noMsgInclude () {
    return this.getVal('gs-config', 'noMsgInclude')
  }

  get howToMaster () {
    return this.getVal('gs-config', 'howToMaster')
  }

  get disconnectToMaster () {
    return this.getVal('gs-config', 'disconnectToMaster')
  }

  get reconnectToMaster () {
    return this.getVal('gs-config', 'reconnectToMaster')
  }

  get firstconnectToMaster () {
    return this.getVal('gs-config', 'firstconnectToMaster')
  }

  get msgStoreTime () {
    return this.getVal('gs-config', 'msgStoreTime')
  }

  get noGroup () {
    return this.getVal('gs-config', 'noGroup')
  }

  get yesGroup () {
    return this.getVal('gs-config', 'yesGroup')
  }

  get muteStop () {
    return this.getVal('gs-config', 'muteStop')
  }

  get shutdownStop () {
    return this.getVal('gs-config', 'shutdownStop') !== false
  }

  get ignoreOnlyReplyAt () {
    return this.getVal('gs-config', 'ignoreOnlyReplyAt')
  }

  get tempMsgReport () {
    return this.getVal('gs-config', 'tempMsgReport')
  }

  get pokeReport () {
    return this.getVal('gs-config', 'pokeReport') !== false
  }

  get fileUrlEnabled () {
    return this.getVal('gs-config', 'fileUrlEnabled') === true
  }

  get fileUrlAlways () {
    return this.getVal('gs-config', 'fileUrlAlways') === true
  }

  get fileUrlThreshold () {
    const value = Number(this.getVal('gs-config', 'fileUrlThreshold'))
    return Number.isFinite(value) && value >= 0 ? value : 15
  }

  get videoUrlEnabled () {
    return this.getVal('gs-config', 'videoUrlEnabled') !== false
  }

  get experimental () {
    return this.getVal('gs-config', 'experimental') === true
  }

  get experimental2 () {
    return this.getVal('gs-config', 'experimental2') === true
  }

  get messageBuild () {
    const defaults = this.getdefSet('gs-config') || {}
    const userConfig = this.getConfig('gs-config') || {}
    const defaultsMB = defaults.messageBuild
    const userMB = userConfig.messageBuild
    const legacyTop = userConfig.legacyReply

    // 配置对象只在文件重新加载时替换，按引用比对即可命中缓存，避免每条回包重复深合并
    const cache = this._messageBuildCache
    if (cache && cache.defaultsMB === defaultsMB && cache.userMB === userMB && cache.legacyTop === legacyTop) {
      return cache.value
    }

    const messageBuild = _.merge({}, defaultsMB || {}, userMB || {})
    const usesNewLegacy = Object.hasOwn(userMB || {}, 'legacyReply')

    // 旧版顶层配置只在用户尚未显式设置新版 Legacy 时作为迁移来源。
    if (!usesNewLegacy && legacyTop !== undefined) {
      messageBuild.legacyReply = legacyTop
    }

    const value = normalizeMessageBuild(messageBuild, defaults.legacyReply)
    this._messageBuildCache = { defaultsMB, userMB, legacyTop, value }
    return value
  }

  get groupIntercept () {
    return this.getVal('gs-config', 'groupIntercept') || []
  }

  get pluginEnabled () {
    return this.getVal('gs-config', 'pluginEnabled')
  }

  get enabledBots () {
    return this.getVal('gs-config', 'enabledBots') || []
  }

  /** 读取单个配置项：用户配置优先，缺省回退默认配置，避免每次都做整表浅拷贝 */
  getVal (name, key) {
    const config = this.getConfig(name)
    if (config && typeof config === 'object' && config[key] !== undefined) return config[key]
    const def = this.getdefSet(name)
    return def && typeof def === 'object' ? def[key] : undefined
  }

  getDefOrConfig (name) {
    let def = this.getdefSet(name) || {}
    let config = this.getConfig(name) || {}
    return { ...def, ...config }
  }

  getdefSet (name) {
    return this.getYaml('default_config', name)
  }

  getConfig (name) {
    return this.getYaml('config', name)
  }

  getYaml (type, name) {
    let file = `${Plugin_Path}/config/${type}/${name}.yaml`
    let key = `${type}.${name}`
    if (Object.hasOwn(this.config, key)) return this.config[key]
    this.config[key] = YAML.parse(fs.readFileSync(file, 'utf8'))
    this.watch(file, name, type)
    return this.config[key]
  }

  watch (file, name, type = 'default_config') {
    let key = `${type}.${name}`
    if (!this.oldConfig[key] && this.config[key] !== undefined) {
      this.oldConfig[key] = _.cloneDeep(this.config[key])
    }
    if (this.watcher[key]) return
    const watcher = chokidar.watch(file)
    let pending = null
    // 合并短时间内的多次写盘事件（例如 Web 面板一次保存多个字段），避免重复解析与重连
    watcher.on('change', () => {
      if (pending) clearTimeout(pending)
      pending = setTimeout(() => {
        pending = null
        this.handleConfigChange(name, type).catch(err => {
          logger.error(`[gs-plugin] 处理配置文件变更失败: ${err.message}`)
        })
      }, 120)
      pending.unref?.()
    })
    this.watcher[key] = watcher
  }

  async handleConfigChange (name, type = 'config') {
    const key = `${type}.${name}`
    delete this.config[key]
    if (typeof Bot == 'undefined') return
    logger.mark(`[gs-plugin][修改配置文件][${type}][${name}]`)
    if (name !== 'gs-config') return

    const oldConfig = this.oldConfig[key]
    delete this.oldConfig[key]
    const newConfig = this.getYaml(type, name) || {}
    if (!oldConfig) return
    const object = this.findDifference(oldConfig, newConfig)
    for (const diffKey in object) {
      if (!Object.hasOwnProperty.call(object, diffKey)) continue
      const value = object[diffKey]
      // 插件总开关变更
      if (diffKey === 'pluginEnabled') {
        if (value.newValue === true) {
          logger.mark('[gs-plugin] 插件已开启，重新初始化所有连接')
          await initWebSocket()
        } else if (value.newValue === false) {
          logger.mark('[gs-plugin] 插件已关闭，断开所有连接')
          clearWebSocket()
        }
        continue
      }
      // 启用BOT列表变更
      if (diffKey === 'enabledBots') {
        logger.mark('[gs-plugin] 启用BOT列表已变更，重新初始化所有连接')
        clearWebSocket()
        await initWebSocket()
        continue
      }
      const arr = diffKey.split('.')
      if (diffKey === 'servers' || arr[0] === 'servers') {
        logger.mark('[gs-plugin] 连接配置已变更，重新初始化所有连接')
        clearWebSocket()
        await initWebSocket()
        continue
      }
      // 其他配置项（黑名单、白名单、前缀拦截等）运行时读取，即时生效
      logger.mark(`[gs-plugin] 配置项 ${diffKey} 已更新，即时生效`)
    }
  }

  getCfg () {
    let gsconfig = this.getDefOrConfig('gs-config')
    return { ...gsconfig }
  }

  modify (name, key, value, type = 'config') {
    if (!key) return
    let path = `${Plugin_Path}/config/${type}/${name}.yaml`
    // 写入前确保 oldConfig 保存的是修改前的完整快照
    const configKey = `${type}.${name}`
    if (this.config[configKey] && !this.oldConfig[configKey]) {
      this.oldConfig[configKey] = _.cloneDeep(this.config[configKey])
    }
    new YamlReader(path).set(key, value)
    // 清除缓存，下次读取时从文件重新加载
    delete this.config[configKey]
  }

  findDifference (obj1, obj2, parentKey = '') {
    const result = {}
    for (const key in obj1) {
      const fullKey = parentKey ? `${parentKey}.${key}` : key
      if (_.isObject(obj1[key]) && _.isObject(obj2[key])) {
        const diff = this.findDifference(obj1[key], obj2[key], fullKey)
        if (!_.isEmpty(diff)) {
          Object.assign(result, diff)
        }
      } else if (!_.isEqual(obj1[key], obj2[key])) {
        result[fullKey] = { oldValue: obj1[key], newValue: obj2[key] }
      }
    }
    for (const key in obj2) {
      if (!Object.prototype.hasOwnProperty.call(obj1, key)) {
        const fullKey = parentKey ? `${parentKey}.${key}` : key
        result[fullKey] = { oldValue: undefined, newValue: obj2[key] }
      }
    }
    return result
  }
}

export default new Config()
