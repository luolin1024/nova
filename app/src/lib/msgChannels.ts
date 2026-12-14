// 消息渠道规格（T-107 A2）：五渠道的凭据字段、必填口径、能力边界说明卡。
// 纯数据 + 纯函数（无 React/无后端依赖），供 MessagingView 与 node 单测共用。

export type MsgCredKey = 'app_id' | 'app_secret' | 'corpid' | 'agentid' | 'bridge_url'

export interface MsgCredField {
  key: MsgCredKey
  label: string
  placeholder: string
  /** 密码框（不回显明文） */
  secret?: boolean
  /** false = 可选（如个人微信桥 Token） */
  required: boolean
}

export interface MsgChannelSpec {
  kind: string
  label: string
  /** 回调依赖型渠道（仅发送）：状态卡打「仅发送」徽标 */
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
      '当前为仅发送：收消息方向依赖企业微信的公网回调服务器，Nova 是纯本地应用、不引入第三方公网服务，所以暂不支持收；因此也还没有可回复的会话，发送管线已就绪。',
    ],
  },
  {
    kind: 'mp',
    label: '公众号',
    sendOnly: true,
    fields: [
      { key: 'app_id', label: 'AppID', placeholder: 'AppID（公众号「基本配置」）', required: true },
      { key: 'app_secret', label: 'AppSecret', placeholder: 'AppSecret', secret: true, required: true },
    ],
    guide: [
      '公众号后台「设置与开发 → 基本配置」拿 AppID / AppSecret 填进来。',
      '当前为仅发送：收消息方向依赖公众号的公网服务器配置，Nova 是纯本地应用、不引入第三方公网服务，所以暂不支持收；客服消息也只能在用户 48 小时内互动过之后回复。',
    ],
  },
  {
    kind: 'wxpersonal',
    label: '个人微信',
    sendOnly: false,
    fields: [
      { key: 'bridge_url', label: '桥地址', placeholder: '如 http://127.0.0.1:10086', required: true },
      { key: 'app_secret', label: 'Token（可选）', placeholder: '桥的鉴权 Token（没设就留空）', secret: true, required: false },
    ],
    guide: [
      '需要在本机运行微信客户端和一个微信桥服务（WeChatFerry 类开源桥，Windows）。桥需提供三个 HTTP 接口：GET /ping、GET /messages?after=序号、POST /send；把桥地址填进来，鉴权 Token 可选。',
      '个人微信为非官方接口，存在账号风控风险，请自行评估后使用；桥未运行时无法连接。',
    ],
  },
]

export const specOf = (kind: string): MsgChannelSpec | undefined => MSG_CHANNEL_SPECS.find(s => s.kind === kind)

/** 凭据草稿（表单态：五字段扁平，未用的留空，保存时整包交给后端按渠道校验） */
export type MsgCredDraft = Record<MsgCredKey, string>

export const EMPTY_CRED_DRAFT: MsgCredDraft = { app_id: '', app_secret: '', corpid: '', agentid: '', bridge_url: '' }

/** 按渠道判必填项齐备；返回缺失项的展示名（空串 = 齐备），供表单校验与提示 */
export function credMissing(kind: string, draft: Partial<MsgCredDraft>): string {
  const spec = specOf(kind)
  if (!spec) return ''
  const miss = spec.fields.filter(f => f.required && !(draft[f.key] ?? '').trim())
  return miss.map(f => f.label).join('、')
}
