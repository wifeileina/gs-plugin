import lodash from 'lodash'
import { Config, getBotList } from './components/index.js'

function parseAddress(address) {
  const match = String(address || '').match(/^(wss?):\/\/([^:/]+):(\d+)(\/.*)?$/)
  if (match) return { protocol: match[1], host: match[2], port: Number(match[3]), path: match[4] || '/ws/yunzai' }
  return { protocol: 'ws', host: '127.0.0.1', port: 8765, path: '/ws/yunzai' }
}

function buildAddress({ protocol, host, port, path }) {
  const safeProtocol = protocol === 'wss' ? 'wss' : 'ws'
  const safeHost = String(host || '127.0.0.1').trim()
  const safePort = Number(port) || 8765
  let safePath = String(path || '/ws/yunzai').trim()
  if (!safePath.startsWith('/')) safePath = `/${safePath}`
  return `${safeProtocol}://${safeHost}:${safePort}${safePath}`
}

// 支持锅巴
export function supportGuoba() {
  let groupList = Array.from(Bot.gl.values())
  groupList = groupList.map(item => item = { label: `${item.group_name}-${item.group_id}`, value: item.group_id })

  // 获取已连接的BOT列表（含协议端信息）
  const botList = getBotList()

  return {
    // 插件信息，将会显示在前端页面
    pluginInfo: {
      name: 'gs-plugin',
      title: 'gsuid_core adapter',
      author: '@Ileina',
      authorLink: 'https://gitee.com/Ileina',
      link: 'https://gitee.com/Ileina/ws-plugin',
      isV3: true,
      isV2: false,
      description: 'gs-adapter — 早柚核心连接适配器插件，用于 Bot 与早柚核心之间的消息转发',
      icon: 'bx:link',
      iconColor: 'rgb(152, 212, 241)',
    },
    // 配置项信息
    configInfo: {
      // 配置项 schemas（使用 SOFT_GROUP_BEGIN 实现 Tab 分页）
      schemas: [
        // ── Tab: 核心连接 ──
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '连接设置'
        },
        {
          component: 'Divider',
          label: '插件开关'
        },
        {
          field: 'gs.pluginEnabled',
          label: '插件总开关',
          bottomHelpMessage: '关闭后停止所有连接和消息转发',
          component: 'Switch',
        },
        {
          component: 'Divider',
          label: '连接设置'
        },
        {
          field: 'gs.serversList',
          label: '连接列表',
          bottomHelpMessage: '支持多个早柚核心连接；完整地址会保存为 协议://IP:端口/路径，例如 ws://127.0.0.1:8765/ws/yunzai',
          component: 'GSubForm',
          componentProps: {
            multiple: true,
            schemas: [
              {
                field: 'name',
                label: '连接名字',
                component: 'Input',
                required: true
              },
              {
                field: 'protocol',
                label: '协议',
                component: 'Select',
                required: true,
                componentProps: {
                  options: [
                    { label: 'ws', value: 'ws' },
                    { label: 'wss', value: 'wss' }
                  ]
                }
              },
              {
                field: 'host',
                label: '连接地址',
                component: 'Input',
                required: true,
                componentProps: {
                  placeholder: '127.0.0.1'
                }
              },
              {
                field: 'port',
                label: '服务端口',
                component: 'InputNumber',
                required: true,
                componentProps: {
                  min: 1,
                  max: 65535,
                  placeholder: '8765'
                }
              },
              {
                field: 'path',
                label: '连接路径',
                bottomHelpMessage: '例如 /ws/yunzai，可按 bot 或服务端配置填写不同路径',
                component: 'Input',
                required: true,
                componentProps: {
                  placeholder: '/ws/yunzai'
                }
              },
              {
                field: 'enabled',
                label: '启用连接',
                component: 'Switch',
                componentProps: {
                  defaultValue: false
                }
              },
              {
                field: 'reconnectInterval',
                label: '重连间隔',
                component: 'InputNumber',
                required: true,
                componentProps: {
                  addonAfter: '秒'
                }
              },
              {
                field: 'maxReconnectAttempts',
                label: '最大连接次数',
                bottomHelpMessage: '0 为无限制',
                component: 'InputNumber',
                required: true,
                componentProps: {
                  addonAfter: '次'
                }
              },
              {
                field: 'enabledBotsAll',
                label: '转发全部BOT',
                bottomHelpMessage: '开启后转发所有BOT的消息，无需手动指定',
                component: 'Switch'
              },
              {
                field: 'enabledBots',
                label: '指定BOT',
                bottomHelpMessage: '关闭"转发全部BOT"后生效，选择要转发消息的BOT',
                component: 'Select',
                componentProps: {
                  mode: 'multiple',
                  options: botList,
                  placeholder: '请选择要启用的BOT'
                }
              },
              {
                field: 'accessToken',
                label: '鉴权Token',
                bottomHelpMessage: '早柚核心服务需要鉴权时填写',
                component: 'Input'
              }
            ]
          }
        },
        // ── Tab: 消息规则 ──
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '消息规则'
        },
        {
          component: 'Divider',
          label: '群聊消息拦截'
        },
        {
          field: 'gs.groupIntercept',
          label: '拦截规则列表',
          bottomHelpMessage: '指定群聊中，消息前缀匹配时不上报（自动忽略前面的@提及）。botId不填则对所有bot生效',
          component: 'GSubForm',
          componentProps: {
            multiple: true,
            schemas: [
              {
                field: 'botId',
                label: 'BOT账号',
                bottomHelpMessage: '可选，不填则对所有bot生效',
                component: 'Input',
                componentProps: {
                  placeholder: '留空=所有bot'
                }
              },
              {
                field: 'groupIds',
                label: '目标群聊',
                bottomHelpMessage: '要拦截的群聊列表',
                component: 'GSelectGroup',
                componentProps: {
                  allowAdd: true,
                  allowDel: true,
                  mode: 'multiple',
                  options: groupList
                }
              },
              {
                field: 'prefixes',
                label: '拦截前缀',
                bottomHelpMessage: '消息以这些前缀开头时不上报（自动忽略前面的@提及）',
                component: 'GTags',
                componentProps: {
                  allowAdd: true,
                  allowDel: true,
                },
              },
              {
                field: 'atPass',
                label: '被@时放行',
                bottomHelpMessage: '开启后，消息里@了机器人时即使命中前缀也照常上报',
                component: 'Switch'
              },
            ]
          }
        },
        {
          component: 'Divider',
          label: '通知设置'
        },
        {
          field: 'gs.noMsgStart',
          label: '不转发前缀',
          bottomHelpMessage: '以数组内开头的消息不转发',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'gs.noMsgInclude',
          label: '不转发包含',
          bottomHelpMessage: '包含了数组内的消息不转发',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'gs.noGroup',
          label: '黑名单群聊',
          bottomHelpMessage: '数组内的群消息不转发',
          component: 'GSelectGroup',
          componentProps: {
            allowAdd: true,
            allowDel: true,
            mode: 'multiple',
            options: groupList
          }
        },
        {
          field: 'gs.yesGroup',
          label: '白名单群聊',
          bottomHelpMessage: '只转发数组内的群消息',
          component: 'GSelectGroup',
          componentProps: {
            allowAdd: true,
            allowDel: true,
            mode: 'multiple',
            options: groupList
          }
        },
        {
          field: 'gs.disconnectToMaster',
          label: '断开通知',
          bottomHelpMessage: '断开连接时是否通知主人',
          component: 'Switch',
        },
        {
          field: 'gs.reconnectToMaster',
          label: '重连通知',
          bottomHelpMessage: '重新连接成功时是否通知主人',
          component: 'Switch',
        },
        {
          field: 'gs.firstconnectToMaster',
          label: '首次连接通知',
          bottomHelpMessage: '首次连接成功/失败时是否通知主人',
          component: 'Switch',
        },
        // ── Tab: 前缀设置 ──
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '前缀设置'
        },
        {
          component: 'Divider',
          label: '早柚核心前缀设置'
        },
        {
          field: 'gs.gsuidBotPrefixList',
          label: '转发前缀',
          bottomHelpMessage: '按bot账号在转发时自动添加前缀（设置后自动移除 / 前缀）。',
          component: 'GSubForm',
          componentProps: {
            multiple: true,
            schemas: [
              {
                field: 'self_id',
                label: 'BOT账号',
                component: 'Input',
                required: true
              },
              {
                field: 'prefix',
                label: '前缀',
                component: 'Input',
                required: true
              },
              {
                field: 'skipIfHasPrefix',
                label: '有前缀不插入',
                bottomHelpMessage: '开启后，若命令开头是大小写字母或数字，则不再插入自定义前缀',
                component: 'Switch',
                componentProps: {
                  defaultValue: true
                }
              },
              {
                field: 'noPrefixCommands',
                label: '不加前缀命令',
                bottomHelpMessage: '仅当前BOT生效；命中这些命令时不自动添加自定义前缀',
                component: 'Select',
                componentProps: {
                  allowClear: true,
                  mode: 'tags',
                  options: []
                }
              }
            ]
          }
        },
        {
          field: 'gs.gsuidPrefixIgnore',
          label: '前缀忽略',
          bottomHelpMessage: '上报早柚核心前，忽略/剥离消息开头的这些前缀。例如配置 "/" 后，收到 "/ww帮助" 会上报为 "ww帮助"。',
          component: 'Select',
          componentProps: {
            allowClear: true,
            mode: 'tags',
            options: []
          }
        },
        // ── Tab: 消息构造 ──
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '消息构造'
        },
        {
          component: 'Divider',
          label: 'Legacy 模式'
        },
        {
          field: 'gs.messageBuildLegacyReplyEnabled',
          label: '启用 Legacy',
          bottomHelpMessage: '仅对早柚核心回包使用旧版发送方式，不改变 QQBot 的全局 raw 配置',
          component: 'Switch',
        },
        {
          field: 'gs.messageBuildLegacyReplyGroups',
          label: '生效群聊',
          bottomHelpMessage: '留空=所有群聊生效；私聊不受此限制',
          component: 'GSelectGroup',
          componentProps: {
            allowAdd: true,
            allowDel: true,
            mode: 'multiple',
            options: groupList
          }
        },
        {
          field: 'gs.messageBuildLegacyReplyBots',
          label: '生效机器人',
          bottomHelpMessage: '留空=所有机器人生效',
          component: 'Select',
          componentProps: {
            mode: 'multiple',
            options: botList,
            placeholder: '请选择生效的机器人'
          }
        },
        {
          component: 'Divider',
          label: '强制主动消息'
        },
        {
          field: 'gs.messageBuildForceActiveEnabled',
          label: '启用强制主动消息',
          bottomHelpMessage: '启用后对所有 QQBot 群聊使用主动发送；无主动权限的群（40034105）探测到后 30 分钟内改走被动。QQBot 的「合并转发发送方式」不是逐条拆发（split）时同样不启用主动。',
          component: 'Switch'
        },
        {
          field: 'gs.messageBuildForceActiveMatchingMode',
          label: '匹配模式',
          bottomHelpMessage: '关闭时所有回包主动发送；开启时，仅在收到末尾为“攻略”的指令后，当前会话 60 秒内主动发送。',
          component: 'Switch'
        },
        // ── Tab: 高级设置 ──
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '高级设置'
        },
        {
          component: 'Divider',
          label: '合并转发'
        },
        {
          field: 'gs.mergeForward',
          label: '合并转发',
          bottomHelpMessage: '收到合并转发时，展开节点内容并上报到早柚核心',
          component: 'Switch',
        },
        {
          field: 'gs.mergeForwardFlatten',
          label: '合并转发平铺',
          bottomHelpMessage: '开启后将合并转发展开为普通消息段上报；关闭则不展开解析',
          component: 'Switch',
        },
        {
          field: 'gs.mergeForwardTextOnly',
          label: '合并转发仅文字',
          bottomHelpMessage: '开启后只上报合并转发中的文字，忽略图片/文件/语音等',
          component: 'Switch',
        },
        {
          component: 'Divider',
          label: '其他设置'
        },
        {
          field: 'gs.muteStop',
          label: '禁言拦截',
          bottomHelpMessage: '被禁言或全体禁言时不转发消息',
          component: 'Switch',
        },
        {
          field: 'gs.shutdownStop',
          label: '关机状态联动',
          bottomHelpMessage: 'Yunzai 执行 #关机 后停止消息上报，#开机 后自动恢复',
          component: 'Switch',
        },
        {
          field: 'gs.ignoreOnlyReplyAt',
          label: '忽略仅艾特',
          bottomHelpMessage: '忽略云崽配置文件的仅艾特/前缀限制',
          component: 'Switch',
        },
        {
          field: 'gs.tempMsgReport',
          label: '临时会话',
          bottomHelpMessage: '是否转发临时会话消息',
          component: 'Switch',
        },
        {
          field: 'gs.pokeReport',
          label: '戳一戳上报',
          bottomHelpMessage: '戳一戳上报为早柚核心 meta 事件，供早柚核心侧插件监听',
          component: 'Switch',
        },
        {
          component: 'Divider',
          label: '文件/媒体传输'
        },
        {
          field: 'gs.fileUrlEnabled',
          label: 'URL 开关',
          bottomHelpMessage: '文件、音频上报早柚核心时可用链接代替 base64；关闭后一律内嵌 base64',
          component: 'Switch',
        },
        {
          field: 'gs.fileUrlAlways',
          label: '全量 URL',
          bottomHelpMessage: '开启后所有文件/音频都直接上报链接（忽略阈值）',
          component: 'Switch',
        },
        {
          field: 'gs.fileUrlThreshold',
          label: 'URL 阈值',
          bottomHelpMessage: '文件/音频超过该大小时自动改用链接上报，避免 base64 撑爆 WebSocket 帧',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '15',
            addonAfter: 'MB'
          },
        },
        {
          field: 'gs.videoUrlEnabled',
          label: '视频直链上报',
          bottomHelpMessage: '视频有 http(s) 直链时直接上报链接，由早柚核心侧下载或按 provider 的 video_url 配置透传；关闭后下载内嵌 base64',
          component: 'Switch',
        },
        {
          field: 'gs.experimental',
          label: '实验性功能',
          bottomHelpMessage: '开启后被引用的视频/语音/文件改写为正文直链（不再作为媒体段上报）；默认关闭',
          component: 'Switch',
        },
        {
          field: 'gs.experimental2',
          label: '实验性2',
          bottomHelpMessage: '引用时在被引用正文前加 [引用 昵称]，让 AI 知道原话出自谁；关闭时保持纯原文交给早柚核心消解。默认关闭，开启会影响早柚核心的引用对象匹配',
          component: 'Switch',
        },
        {
          field: 'gs.msgStoreTime',
          label: '消息存储时间',
          bottomHelpMessage: '消息存储时间，用于回复消息',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '请输入时间',
            addonAfter: '秒'
          },
        },
        {
          field: 'gs.taskQueue',
          label: '数据库同步锁',
          bottomHelpMessage: '0为关闭，大于0为开启并设置并发数',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '0',
          },
        },
      ],
      // 获取配置数据方法（用于前端填充显示数据）
      getConfigData() {
        const gs = Config.getDefOrConfig('gs-config')
        const prefixMap = gs.gsuidBotPrefix || {}
        gs.gsuidBotPrefixList = Object.keys(prefixMap).map(self_id => {
          const item = prefixMap[self_id]
          return {
            self_id,
            prefix: String(item?.prefix || ''),
            skipIfHasPrefix: typeof item?.skipIfHasPrefix === 'boolean' ? item.skipIfHasPrefix : true,
            noPrefixCommands: Array.isArray(item?.noPrefixCommands) ? item.noPrefixCommands : []
          }
        })
        gs.gsuidPrefixIgnore = Array.isArray(gs.gsuidPrefixIgnore) ? gs.gsuidPrefixIgnore : []
        // 确保 pluginEnabled 有默认值
        if (gs.pluginEnabled === undefined) gs.pluginEnabled = false
        // 确保 shutdownStop 有默认值
        if (gs.shutdownStop === undefined) gs.shutdownStop = true
        // 确保 mergeForward 有默认值
        if (gs.mergeForward === undefined) gs.mergeForward = true
        // 确保 mergeForwardTextOnly 有默认值
        if (gs.mergeForwardTextOnly === undefined) gs.mergeForwardTextOnly = true
        // 确保 mergeForwardFlatten 有默认值
        if (gs.mergeForwardFlatten === undefined) gs.mergeForwardFlatten = true
        // 确保 pokeReport 有默认值
        if (gs.pokeReport === undefined) gs.pokeReport = true
        // 确保文件传输配置有默认值
        if (gs.fileUrlEnabled === undefined) gs.fileUrlEnabled = false
        if (gs.fileUrlAlways === undefined) gs.fileUrlAlways = false
        if (gs.fileUrlThreshold === undefined) gs.fileUrlThreshold = 15
        // 确保实验性功能开关有默认值
        if (gs.experimental === undefined) gs.experimental = false
        if (gs.experimental2 === undefined) gs.experimental2 = false
        const messageBuild = Config.messageBuild
        gs.messageBuildLegacyReplyEnabled = messageBuild.legacyReply.enabled
        gs.messageBuildLegacyReplyGroups = messageBuild.legacyReply.groups
        gs.messageBuildLegacyReplyBots = messageBuild.legacyReply.bots
        gs.messageBuildForceActiveEnabled = messageBuild.forceActiveMessage.enabled
        gs.messageBuildForceActiveMatchingMode = messageBuild.forceActiveMessage.matchingMode === true
        const fallbackEnabledBots = Array.isArray(gs.enabledBots) && gs.enabledBots.length > 0 ? gs.enabledBots : ['all']
        // 提取多连接设置
        gs.serversList = (Array.isArray(gs.servers) ? gs.servers : []).map(server => {
          const addr = parseAddress(server.address || '')
          const enabledBots = Array.isArray(server.enabledBots) ? server.enabledBots : fallbackEnabledBots
          return {
            name: server.name || '',
            protocol: addr.protocol,
            host: addr.host,
            port: addr.port,
            path: addr.path,
            enabled: server.enabled === true,
            enabledBotsAll: enabledBots.includes('all'),
            enabledBots: enabledBots.includes('all') ? [] : enabledBots,
            reconnectInterval: server.reconnectInterval ?? 5,
            maxReconnectAttempts: server.maxReconnectAttempts ?? 0,
            accessToken: server.accessToken || ''
          }
        })
        return { gs }
      },
      // 设置配置的方法（前端点确定后调用的方法）
      setConfigData(data, { Result }) {
        let config = Config.getCfg()
        // 合并多连接字段 → 写入 servers
        if ('gs.serversList' in data) {
          const list = Array.isArray(data['gs.serversList']) ? data['gs.serversList'] : []
          const servers = list.map(item => {
            const enabledBots = item?.enabledBotsAll ? ['all'] : (Array.isArray(item?.enabledBots) ? item.enabledBots : [])
            return {
              name: String(item?.name || '').trim(),
              address: buildAddress({
                protocol: item?.protocol,
                host: item?.host,
                port: item?.port,
                path: item?.path
              }),
              enabled: item?.enabled === true,
              enabledBots,
              reconnectInterval: Number(item?.reconnectInterval ?? 5) || 5,
              maxReconnectAttempts: Number(item?.maxReconnectAttempts ?? 0) || 0,
              accessToken: String(item?.accessToken || '')
            }
          }).filter(server => server.name && server.address)
          if (!lodash.isEqual(config.servers || [], servers)) {
            Config.modify('gs-config', 'servers', servers)
          }
          delete data['gs.serversList']
        }
        if ('gs.enabledBotsAll' in data || 'gs.enabledBots' in data) {
          delete data['gs.enabledBotsAll']
          delete data['gs.enabledBots']
        }
        // 收集消息构造表单字段，合并为 messageBuild 对象后写入
        const messageBuildKeys = [
          'gs.messageBuildLegacyReplyEnabled',
          'gs.messageBuildLegacyReplyGroups',
          'gs.messageBuildLegacyReplyBots',
          'gs.messageBuildForceActiveEnabled',
          'gs.messageBuildForceActiveMatchingMode'
        ]
        if (messageBuildKeys.some(key => key in data)) {
          const current = Config.messageBuild
          const next = {
            legacyReply: {
              enabled: 'gs.messageBuildLegacyReplyEnabled' in data
                ? data['gs.messageBuildLegacyReplyEnabled'] === true
                : current.legacyReply.enabled,
              groups: 'gs.messageBuildLegacyReplyGroups' in data
                ? (Array.isArray(data['gs.messageBuildLegacyReplyGroups']) ? data['gs.messageBuildLegacyReplyGroups'].map(String) : [])
                : current.legacyReply.groups,
              bots: 'gs.messageBuildLegacyReplyBots' in data
                ? (Array.isArray(data['gs.messageBuildLegacyReplyBots']) ? data['gs.messageBuildLegacyReplyBots'].map(String) : [])
                : current.legacyReply.bots
            },
            forceActiveMessage: {
              enabled: 'gs.messageBuildForceActiveEnabled' in data
                ? data['gs.messageBuildForceActiveEnabled'] === true
                : current.forceActiveMessage.enabled,
              matchingMode: 'gs.messageBuildForceActiveMatchingMode' in data
                ? data['gs.messageBuildForceActiveMatchingMode'] === true
                : current.forceActiveMessage.matchingMode === true
            }
          }
          if (!lodash.isEqual(config.messageBuild, next)) {
            Config.modify('gs-config', 'messageBuild', next)
          }
          for (const key of messageBuildKeys) delete data[key]
        }
        for (const key in data) {
          let split = key.split('.')
          // 只处理 gs.xxx 形式的字段：没有前缀时 split[1] 为空，
          // 会把整份表单对象写成 null / 空键，导致配置文件重复键解析失败
          if (split[0] !== 'gs' || !split[1]) continue
          if (key === 'gs.gsuidBotPrefixList') {
            const list = Array.isArray(data[key]) ? data[key] : []
            const map = {}
            for (const item of list) {
              const self_id = String(item?.self_id || '').trim()
              const prefix = String(item?.prefix || '')
              const skipIfHasPrefix = typeof item?.skipIfHasPrefix === 'boolean' ? item.skipIfHasPrefix : true
              const noPrefixCommands = Array.isArray(item?.noPrefixCommands)
                ? item.noPrefixCommands.map(cmd => String(cmd || '').trim()).filter(Boolean)
                : []
              if (!self_id || !prefix) continue
              map[self_id] = {
                prefix,
                skipIfHasPrefix,
                noPrefixCommands
              }
            }
            if (!lodash.isEqual(config.gsuidBotPrefix || {}, map)) {
              Config.modify('gs-config', 'gsuidBotPrefix', map)
            }
            continue
          }
          if (lodash.isEqual(config[split[1]], data[key])) continue
          Config.modify('gs-config', split[1], data[key])
        }
        return Result.ok({}, '保存成功~')
      },
    },
  }
}