// 消息渠道规格（T-107 A2；T-163 收敛后三渠道）：凭据字段、必填口径、能力边界说明卡，
// 以及视图首屏健康条（一行一渠道）的纯函数。纯数据 + 纯函数（无 React/无后端依赖），
// 供 MessagingView 与 node 单测共用；kind 集合与 Rust CHANNEL_KINDS 一一对应。

export type MsgCredKey = 'app_id' | 'app_secret' | 'corpid' | 'agentid'

export interface MsgCredField {
  key: MsgCredKey
  label: string
  placeholder: string
  /** 密码框（不回显明文） */
  secret?: boolean
  /** false = 可选 */
  required: boolean
}

export interface MsgChannelSpec {
  kind: string
  label: string
  /** 回调依赖型渠道（仅推送）：状态行打「仅推送」徽标 */
  sendOnly: boolean
  fields: MsgCredField[]
  /** 说明卡段落：收发能力边界 + 从哪拿凭据（利他口径，说清楚不装糊涂） */
  guide: string[]
}

export const MSG_CHANNEL_SPECS: MsgChannelSpec[] = [
  {
    kind: 'feishu',
    label: '飞书机器人',
    sendOnly: false,
    fields: [
      { key: 'app_id', label: 'App ID', placeholder: 'App ID（开放平台「凭证」页）', required: true },
      { key: 'app_secret', label: 'App Secret', placeholder: 'App Secret', secret: true, required: true },
    ],
    guide: [
      '飞书开放平台创建企业自建应用，把 App ID / App Secret 填进来，并在「事件订阅」里选择「使用长连接接收事件」。收发都走官方长连接，不需要公网服务器。',
    ],
  },
  {
    kind: 'qq',
    label: 'QQ 机器人',
    sendOnly: false,
    fields: [
      { key: 'app_id', label: 'AppID', placeholder: 'AppID（QQ 开放平台）', required: true },
      { key: 'app_secret', label: 'AppSecret', placeholder: 'AppSecret', secret: true, required: true },
    ],
    guide: ['QQ 开放平台创建机器人，把 AppID / AppSecret 填进来。收发走官方 WebSocket 网关，不需要公网服务器。'],
  },
  {
    kind: 'wecom',
    label: '企业微信',
    sendOnly: true,
    fields: [
      { key: 'corpid', label: '企业 ID', placeholder: '企业 ID（corpid，我的企业页）', required: true },
      { key: 'app_secret', label: '应用 Secret', placeholder: '应用的 Secret', secret: true, required: true },
      { key: 'agentid', label: 'AgentId', placeholder: '应用的 AgentId（纯数字）', required: true },
    ],
    guide: [
      '企业微信管理后台「应用管理」创建应用：填企业 ID（corpid）、应用的 Secret 与 AgentId。',
      '当前为仅推送：收消息方向依赖企业微信的公网回调服务器，Nova 是纯本地应用、不引入第三方公网服务，所以收不了消息；推送管线已就绪（定时推送见后续版本）。',
    ],
  },
]

/** 收敛删除的渠道展示名（T-163）：老库存量配置灰显「已停止支持」用 */
export const LEGACY_KIND_LABELS: Record<string, string> = { mp: '公众号', wxpersonal: '个人微信' }

export const specOf = (kind: string): MsgChannelSpec | undefined => MSG_CHANNEL_SPECS.find(s => s.kind === kind)

/** 凭据草稿（表单态：字段扁平，未用的留空，保存时整包交给后端按渠道校验） */
export type MsgCredDraft = Record<MsgCredKey, string>

export const EMPTY_CRED_DRAFT: MsgCredDraft = { app_id: '', app_secret: '', corpid: '', agentid: '' }

/** 按渠道判必填项齐备；返回缺失项的展示名（空串 = 齐备），供表单校验与提示 */
export function credMissing(kind: string, draft: Partial<MsgCredDraft>): string {
  const spec = specOf(kind)
  if (!spec) return ''
  const miss = spec.fields.filter(f => f.required && !(draft[f.key] ?? '').trim())
  return miss.map(f => f.label).join('、')
}

/** 健康条行的通道投影（结构最小面，msg_channels 视图行天然满足） */
export interface HealthChannel {
  id: string
  kind: string
  name: string
  enabled: boolean
  configured: boolean
  status: string
  last_active_at?: number | null
}

export interface HealthRow {
  kind: string
  label: string
  /** 该渠道当前通道（未配置 = null，行显示「未配置」引导） */
  channel: HealthChannel | null
  /** 一句话状态 */
  status: string
  /** 已停止支持的存量残留（mp/wxpersonal）：灰显 + 仅可删除 */
  stopped: boolean
}

/** 健康条（PRD §8）：三渠道一行一条（状态点 + 一句话），存量残留渠道附灰显行 */
export function healthRows(channels: HealthChannel[]): HealthRow[] {
  const rows: HealthRow[] = MSG_CHANNEL_SPECS.map(spec => {
    const channel = channels.find(c => c.kind === spec.kind) ?? null
    return { kind: spec.kind, label: spec.label, channel, status: channel ? channel.status : '未配置', stopped: false }
  })
  for (const c of channels) {
    if (!specOf(c.kind)) {
      rows.push({ kind: c.kind, label: LEGACY_KIND_LABELS[c.kind] ?? c.kind, channel: c, status: '已停止支持', stopped: true })
    }
  }
  return rows
}
