import { useEffect, useState } from 'react'
import { backend } from '../../lib/backend'
import { cls } from '../../lib/store'
import {
  accountCancelDelete,
  accountDelete,
  accountDevices,
  accountEntitlements,
  accountLogin,
  accountLogout,
  accountRecoverConfirm,
  accountRecoverRequest,
  accountRegister,
  accountRestore,
  accountUnbind,
  accountUnbindConfirm,
  accountUnbindRequest,
  accountVerifyEmail,
} from '../../lib/store'
import type { AccountDevice, AccountErrorShape, AccountState, Entitlements } from '../../lib/account'
import { LOGGED_OUT, entitlementRows } from '../../lib/account'
import { Later, Row, fmtTime, inputClass } from './shared'

/**
 * 账号分组（W3a / ADR-049）：本地镜像 + 全局状态经 store 的 account* 动作同步。
 * 云同步并入同一目录项（打磨五波 2026-12-04：CloudSyncSection 由 SettingsDialog 账号组渲染，登录门在组内给引导），这里只管账号本体。
 * 每次打开设置都重新挂载：静默恢复会话后拉取设备清单。
 */
export function AccountSection({ base }: { base: string }) {
  const [acc, setAcc] = useState<AccountState>(LOGGED_OUT)
  const [devices, setDevices] = useState<AccountDevice[]>([])
  /** 登录被设备超限（AUTH_DEVICE_LIMIT）拒绝时服务端带回的设备列表：渲染解绑引导面板，不丢弃 */
  const [limitDevices, setLimitDevices] = useState<AccountDevice[]>([])
  const [accEmail, setAccEmail] = useState('')
  const [accPassword, setAccPassword] = useState('')
  const [accMsg, setAccMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [accBusy, setAccBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  /** 免登录解绑（T-86，409 设备超限唯一死锁出口）：目标设备 + 验证码 + 流程内消息 */
  const [unbind, setUnbind] = useState<{ id: string; name: string } | null>(null)
  const [unbindCode, setUnbindCode] = useState('')
  const [unbindMsg, setUnbindMsg] = useState<{ ok: boolean; text: string } | null>(null)
  /** 找回密码（T-86，未登录可用）：idle=未开始；requested=邮件已发，等令牌 + 新密码 */
  const [recovering, setRecovering] = useState<'idle' | 'form' | 'requested'>('idle')
  const [recoverToken, setRecoverToken] = useState('')
  const [recoverPassword, setRecoverPassword] = useState('')
  /** 邮箱验证（T-86，生产态注册 email_verified=false 时出现；dev 恒 true 不走此路径） */
  const [verifyPending, setVerifyPending] = useState(false)
  const [verifyToken, setVerifyToken] = useState('')
  /** 权益三只读行数据（PRD 2026-12-05）：null = 拉取中/任何失败 → 三行 `--`；不进全局 store、无定时器 */
  const [ent, setEnt] = useState<Entitlements | null>(null)

  /** 本地镜像与全局 store 对齐（读纯本地状态，不发网络请求） */
  const syncAcc = async (): Promise<AccountState> => {
    const st = await backend.accountGetState()
    const next: AccountState = st.state === 'logged_in' && st.email ? { ...LOGGED_OUT, state: 'logged_in', email: st.email } : LOGGED_OUT
    setAcc(next)
    return next
  }

  const refreshDevices = async () => {
    const r = await accountDevices()
    if (r.ok) setDevices(r.devices)
    else setAccMsg({ ok: false, text: r.err.message })
    await syncAcc()
  }

  // 打开时读账号现状；未登录但钥匙串还有 refresh token 就静默恢复一次会话（失败保持未登录、不提示）
  useEffect(() => {
    void (async () => {
      if ((await syncAcc()).state === 'logged_out') {
        await accountRestore()
        if ((await syncAcc()).state === 'logged_in') void refreshDevices()
        return
      }
      void refreshDevices()
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 权益三只读行（PRD 2026-12-05）：拉取时机 = 设置打开（组件挂载）后 logged_in 即拉一次，
  // 覆盖挂载已登录 / 组件内登录成功 / 静默恢复三路；重开设置即刷新，无手动刷新按钮（PRD 裁定）。
  // 任何失败静默 `--`：不写 accMsg、不 toast；NEED_RELOGIN 时镜像沿既有逻辑回 logged_out，三行随之隐藏。
  useEffect(() => {
    if (acc.state !== 'logged_in') return
    let alive = true
    setEnt(null) // 重开设置/重登即刷新（PRD 状态流转）：先回 `--`，不闪上次会话的旧值
    void accountEntitlements().then(async v => {
      if (!alive) return
      setEnt(v)
      if (!v) await syncAcc() // 纯本地读镜像：会话被服务端判死时行随 logged_out 隐藏
    })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acc.state])

  /** 账号动作统一走 store 动作：成功更新本地镜像与全局状态，失败行内提示（错误文案来自服务端，即 PRD 文案） */
  const accAction = async (
    fn: () => Promise<{ ok: true; state: AccountState } | { ok: false; err: AccountErrorShape }>,
    okText?: string,
  ) => {
    setAccBusy(true)
    try {
      const r = await fn()
      if (r.ok) {
        setAcc(r.state)
        setAccPassword('')
        setConfirmDelete(false)
        setLimitDevices([])
        setAccMsg(okText ? { ok: true, text: okText } : null)
        if (r.state.state === 'logged_out') setDevices([])
        return true
      }
      // 设备超限：服务端带回的设备列表进解绑引导面板（ADR-049：拒新登录不踢旧设备）
      setLimitDevices(r.err.code === 'AUTH_DEVICE_LIMIT' && r.err.devices ? r.err.devices : [])
      setAccMsg({ ok: false, text: r.err.message })
      void syncAcc() // 会话被服务端判死（NEED_RELOGIN）时把本地镜像同步回 logged_out
      return false
    } finally {
      setAccBusy(false)
    }
  }

  const unbindDevice = async (id: string) => {
    setAccBusy(true)
    try {
      const r = await accountUnbind(id)
      if (r.ok) setDevices(r.devices)
      else setAccMsg({ ok: false, text: r.err.message })
    } finally {
      setAccBusy(false)
    }
  }
  // ---------- 免登录解绑（T-86）：选设备 → 邮箱收 6 位码 → 确认解绑 → 回登录表单 ----------
  const requestUnbind = async (d: AccountDevice) => {
    if (!accEmail.includes('@')) {
      setAccMsg({ ok: false, text: '请先在上方填写该账号的注册邮箱，再申请解绑验证码。' })
      return
    }
    setAccBusy(true)
    try {
      const r = await accountUnbindRequest(accEmail, d.id)
      if (r.ok) {
        setUnbind({ id: d.id, name: d.name })
        setUnbindCode('')
        setUnbindMsg(null)
      } else {
        setAccMsg({ ok: false, text: r.err.message })
      }
    } finally {
      setAccBusy(false)
    }
  }

  const confirmUnbind = async () => {
    if (!unbind) return
    setAccBusy(true)
    try {
      const r = await accountUnbindConfirm(accEmail, unbind.id, unbindCode)
      if (r.ok) {
        setUnbind(null)
        setLimitDevices([]) // 已解绑一台：收起面板回登录表单重登
        setAccMsg({ ok: true, text: '设备已解绑，请重新登录。' })
      } else {
        setUnbindMsg({ ok: false, text: r.err.message }) // UNBIND_CODE_INVALID / DEVICE_NOT_FOUND / RATE_LIMITED 原文透传
      }
    } finally {
      setAccBusy(false)
    }
  }

  // ---------- 找回密码（T-86，未登录可用）：邮箱 → 令牌 + 新密码（服务端改密并吊销全部会话） ----------
  const requestRecover = async () => {
    if (!accEmail.includes('@')) {
      setAccMsg({ ok: false, text: '请先填写注册邮箱，再发送找回邮件。' })
      return
    }
    setAccBusy(true)
    try {
      const r = await accountRecoverRequest(accEmail)
      if (r.ok) {
        setRecovering('requested')
        setRecoverToken('')
        setRecoverPassword('')
        setAccMsg(null)
      } else {
        setAccMsg({ ok: false, text: r.err.message })
      }
    } finally {
      setAccBusy(false)
    }
  }

  const confirmRecover = async () => {
    setAccBusy(true)
    try {
      const r = await accountRecoverConfirm(recoverToken, recoverPassword)
      if (r.ok) {
        setRecovering('idle')
        setRecoverToken('')
        setRecoverPassword('')
        setAccMsg({ ok: true, text: '密码已重置，请用新密码登录。' })
      } else {
        setAccMsg({ ok: false, text: r.err.message }) // WEAK_PASSWORD / RECOVERY_TOKEN_INVALID 原文透传
      }
    } finally {
      setAccBusy(false)
    }
  }

  // ---------- 注册（T-86）：生产态 email_verified=false → 出邮箱验证面板（dev 恒 true 直提示登录） ----------
  const register = async () => {
    setAccBusy(true)
    try {
      const r = await accountRegister(accEmail, accPassword)
      if (r.ok) {
        setAccPassword('')
        if (r.email_verified) {
          setVerifyPending(false)
          setAccMsg({ ok: true, text: '注册成功，请登录' })
        } else {
          setVerifyPending(true)
          setAccMsg({ ok: true, text: '注册成功：请查收验证邮件，粘贴令牌完成验证后登录。' })
        }
      } else {
        setAccMsg({ ok: false, text: r.err.message })
      }
    } finally {
      setAccBusy(false)
    }
  }

  const confirmVerify = async () => {
    setAccBusy(true)
    try {
      const r = await accountVerifyEmail(verifyToken)
      if (r.ok) {
        setVerifyPending(false)
        setVerifyToken('')
        setAccMsg({ ok: true, text: '邮箱已验证，请登录。' })
      } else {
        setAccMsg({ ok: false, text: r.err.message }) // VERIFICATION_TOKEN_INVALID 原文透传
      }
    } finally {
      setAccBusy(false)
    }
  }

  const canSubmit = accEmail.includes('@') && accPassword.length > 0 && !accBusy

  return (
    <>
      {acc.state === 'logged_out' ? (
        <>
          {verifyPending && (
            <div role="status" className="mb-2 rounded-md border border-accent bg-paper-deep px-3 py-2.5">
              <p className="text-small text-muted">
                验证邮件已发送到 {accEmail}。粘贴邮件中的验证令牌完成邮箱验证（1 天内有效；开发环境在服务端控制台查看令牌）。
              </p>
              <div className="mt-2 flex items-center gap-2">
                <input
                  value={verifyToken}
                  onChange={e => setVerifyToken(e.target.value)}
                  placeholder="验证令牌"
                  aria-label="邮箱验证令牌"
                  className={inputClass}
                />
                <button
                  type="button"
                  disabled={accBusy || !verifyToken.trim()}
                  onClick={() => void confirmVerify()}
                  className="flex-none rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse disabled:opacity-45"
                >
                  验证邮箱
                </button>
              </div>
            </div>
          )}
          <Row label="邮箱" labelledBy={`${base}-acc-email`} hint="注册即登录同一入口；密码找回走邮件">
            <input
              id={`${base}-acc-email`}
              type="email"
              autoComplete="email"
              spellCheck={false}
              value={accEmail}
              onChange={e => setAccEmail(e.target.value)}
              placeholder="you@example.com"
              className={inputClass}
            />
          </Row>
          {recovering === 'idle' ? (
            <Row label="密码" labelledBy={`${base}-acc-password`} hint="至少 8 位，同时包含字母与数字">
              <input
                id={`${base}-acc-password`}
                type="password"
                autoComplete="current-password"
                value={accPassword}
                onChange={e => setAccPassword(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && canSubmit) void accAction(() => accountLogin(accEmail, accPassword))
                }}
                className={inputClass}
              />
            </Row>
          ) : (
            <>
              {recovering === 'form' && (
                <p role="status" className="my-2 text-caption text-muted">输入注册邮箱，我们会发送找回邮件（找回令牌 1 小时内有效）。</p>
              )}
              {recovering === 'requested' && (
                <>
                  <p role="status" className="my-2 text-caption text-muted">
                    找回邮件已发送到 {accEmail}：粘贴邮件中的找回令牌并设置新密码（1 小时内有效；开发环境在服务端控制台查看令牌）。
                  </p>
                  <Row label="找回令牌" labelledBy={`${base}-rec-token`} hint="邮件链接里的令牌，原样粘贴">
                    <input
                      id={`${base}-rec-token`}
                      value={recoverToken}
                      onChange={e => setRecoverToken(e.target.value)}
                      spellCheck={false}
                      className={inputClass}
                    />
                  </Row>
                  <Row label="新密码" labelledBy={`${base}-rec-password`} hint="至少 8 位，同时包含字母与数字">
                    <input
                      id={`${base}-rec-password`}
                      type="password"
                      autoComplete="new-password"
                      value={recoverPassword}
                      onChange={e => setRecoverPassword(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && recoverToken.trim() && recoverPassword.length > 0) void confirmRecover()
                      }}
                      className={inputClass}
                    />
                  </Row>
                </>
              )}
            </>
          )}
          <div className="flex items-center justify-end gap-3 py-3">
            {accMsg && (
              <p role={accMsg.ok ? 'status' : 'alert'} className={`min-w-0 flex-1 truncate text-right text-caption ${accMsg.ok ? 'text-faint' : 'text-danger'}`}>
                {accMsg.text}
              </p>
            )}
            {recovering === 'idle' ? (
              <>
                <button
                  type="button"
                  disabled={accBusy}
                  onClick={() => {
                    setRecovering('form')
                    setAccMsg(null)
                  }}
                  className="mr-auto text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink disabled:opacity-45"
                >
                  忘记密码？
                </button>
                <button
                  type="button"
                  disabled={!canSubmit}
                  aria-busy={accBusy}
                  onClick={() => void register()}
                  className="rounded-sm border border-line bg-paper px-3 py-1.5 text-small font-medium text-ink hover:border-accent hover:text-accent-ink disabled:opacity-45"
                >
                  注册
                </button>
                <button
                  type="button"
                  disabled={!canSubmit}
                  aria-busy={accBusy}
                  onClick={() => void accAction(() => accountLogin(accEmail, accPassword))}
                  className="rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse hover:bg-accent-hover disabled:opacity-45"
                >
                  登录
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={accBusy}
                  onClick={() => {
                    setRecovering('idle')
                    setAccMsg(null)
                  }}
                  className="mr-auto text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink disabled:opacity-45"
                >
                  返回登录
                </button>
                <button
                  type="button"
                  disabled={accBusy || !accEmail.includes('@')}
                  aria-busy={accBusy}
                  onClick={() => void requestRecover()}
                  className="rounded-sm border border-line bg-paper px-3 py-1.5 text-small font-medium text-ink hover:border-accent hover:text-accent-ink disabled:opacity-45"
                >
                  发送找回邮件
                </button>
                {recovering === 'requested' && (
                  <button
                    type="button"
                    disabled={accBusy || !recoverToken.trim() || recoverPassword.length === 0}
                    aria-busy={accBusy}
                    onClick={() => void confirmRecover()}
                    className="rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse disabled:opacity-45"
                  >
                    重置密码
                  </button>
                )}
              </>
            )}
          </div>
          {limitDevices.length > 0 && (
            <div role="alert" className="my-2 rounded-md border border-danger bg-paper-deep px-3 py-2.5">
              <p className="text-small font-medium text-danger">已达设备数量上限（5 台）</p>
              <p className="mt-0.5 text-caption text-muted">请先解绑一台设备后再登录；解绑不会删除该设备上的本地知识库。</p>
              <ul className="mt-2">
                {limitDevices.map(d => (
                  <li key={d.id} className="flex items-center justify-between gap-4 border-b border-line-soft py-2 last:border-b-0">
                    <div className="min-w-0">
                      <p className="truncate text-body text-ink">{d.name}</p>
                      <p className="text-caption text-faint">{[d.platform, fmtTime(d.last_active_at)].filter(Boolean).join(' · ')}</p>
                    </div>
                    <button
                      type="button"
                      disabled={accBusy}
                      onClick={() => void requestUnbind(d)}
                      className="flex-none text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-danger disabled:opacity-45"
                    >
                      解绑
                    </button>
                  </li>
                ))}
              </ul>
              {unbind && (
                <div className="mt-2 rounded-sm border border-line bg-panel px-3 py-2.5">
                  <p className="text-caption text-muted">
                    正在解绑「{unbind.name}」：验证码已发送到 {accEmail}（10 分钟内有效；开发环境在服务端控制台查看验证码）。
                  </p>
                  {unbindMsg && (
                    <p role="alert" className="mt-1 text-caption text-danger">
                      {unbindMsg.text}
                    </p>
                  )}
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      value={unbindCode}
                      onChange={e => setUnbindCode(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && unbindCode.trim()) void confirmUnbind()
                      }}
                      placeholder="6 位验证码"
                      aria-label="解绑验证码"
                      className={inputClass}
                    />
                    <button
                      type="button"
                      disabled={accBusy || !unbindCode.trim()}
                      onClick={() => void confirmUnbind()}
                      className="flex-none rounded-sm bg-danger px-3 py-1.5 text-small font-medium text-inverse disabled:opacity-45"
                    >
                      确认解绑
                    </button>
                    <button
                      type="button"
                      disabled={accBusy}
                      onClick={() => setUnbind(null)}
                      className="flex-none text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink disabled:opacity-45"
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          {acc.pending_deletion && (
            <div role="status" className="my-2 rounded-md border border-dashed border-danger bg-paper-deep px-3 py-2.5 text-small leading-relaxed text-muted">
              账号已申请注销，将于 {fmtTime(acc.purge_at)} 删除云端数据（7 天冷静期）。本地知识库不受影响。
              <button
                type="button"
                disabled={accBusy}
                onClick={() => void accAction(() => accountCancelDelete(), '已撤销注销申请')}
                className="ml-1 font-medium text-accent-ink hover:underline disabled:opacity-45"
              >
                撤销注销
              </button>
            </div>
          )}
          <Row label="当前账号" labelledBy={`${base}-acc-user`} hint="登录只解锁云服务；本地功能与登录状态无关">
            <span className="block break-all text-right text-body text-ink">{acc.email}</span>
          </Row>
          {/* 权益三只读行（PRD 2026-12-05）：值 = entitlementRows 映射（API 字段直译），零按钮零引导文案 */}
          {entitlementRows(ent).map(r => (
            <Row key={r.id} label={r.label} labelledBy={`${base}-ent-${r.id}`} hint="">
              <span data-ent={r.id} className="block break-all text-right text-body text-ink">
                {r.value}
              </span>
            </Row>
          ))}
          <div className="py-2">
            <p className="pb-1 pt-1 text-label font-semibold text-faint">已绑定设备（上限 5 台）</p>
            <div>
              {devices.map(d => (
                <div key={d.id} className="flex items-center justify-between gap-4 border-b border-line-soft py-2 last:border-b-0">
                  <div className="min-w-0">
                    <p className="truncate text-body text-ink">
                      {d.name}
                      {d.current && <span className="ml-1.5 text-caption text-accent-ink">（当前设备）</span>}
                    </p>
                    <p className="text-caption text-faint">{[d.platform, fmtTime(d.last_active_at)].filter(Boolean).join(' · ')}</p>
                  </div>
                  <button
                    type="button"
                    disabled={accBusy}
                    onClick={() => void unbindDevice(d.id)}
                    className="flex-none text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-danger disabled:opacity-45"
                  >
                    解绑
                  </button>
                </div>
              ))}
              {devices.length === 0 && <p className="py-2 text-caption text-faint">设备列表为空，或暂时读取不到。</p>}
            </div>
          </div>
          {/* 云同步开关与冲突处理在「云同步」目录项（设计波双栏设置），这里留一句指路 */}
          <Later>云同步（开关 / 立即同步 / 冲突取舍）在「云同步」分组里，作用于当前打开的知识库。</Later>
          <div className="flex items-center justify-end gap-3 py-3">
            {accMsg && (
              <p role={accMsg.ok ? 'status' : 'alert'} className={`min-w-0 flex-1 truncate text-right text-caption ${accMsg.ok ? 'text-faint' : 'text-danger'}`}>
                {accMsg.text}
              </p>
            )}
            <button
              type="button"
              disabled={accBusy}
              onClick={() => void accAction(() => accountLogout(), '已退出登录')}
              className="rounded-sm border border-line bg-paper px-3 py-1.5 text-small font-medium text-ink hover:border-accent hover:text-accent-ink disabled:opacity-45"
            >
              退出登录
            </button>
            {!acc.pending_deletion && (
              <button
                type="button"
                disabled={accBusy}
                onClick={() => {
                  // 二次确认：第一下只亮出后果文案，再点一下才真的申请注销
                  if (!confirmDelete) {
                    setConfirmDelete(true)
                    return
                  }
                  void accAction(() => accountDelete(), '已申请注销：7 天冷静期内可撤销')
                }}
                className={cls(
                  'rounded-sm px-3 py-1.5 text-small font-medium transition-colors duration-(--nova-duration-fast) ease-standard disabled:opacity-45',
                  confirmDelete ? 'bg-danger text-inverse' : 'border border-line bg-paper text-muted hover:border-danger hover:text-danger',
                )}
              >
                {confirmDelete ? '再点一次确认（7 天后删除云端数据，本地库不受影响）' : '注销账号'}
              </button>
            )}
          </div>
          <Later>注销有 7 天冷静期，可随时撤销；到期删除云端数据与账号，本地知识库不受影响。</Later>
        </>
      )}
    </>
  )
}
