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
  accountRegister,
  accountRestore,
  accountUnbind,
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

  const canSubmit = accEmail.includes('@') && accPassword.length > 0 && !accBusy

  return (
    <>
      {acc.state === 'logged_out' ? (
        <>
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
          <div className="flex items-center justify-end gap-3 py-3">
            {accMsg && (
              <p role={accMsg.ok ? 'status' : 'alert'} className={`min-w-0 flex-1 truncate text-right text-caption ${accMsg.ok ? 'text-faint' : 'text-danger'}`}>
                {accMsg.text}
              </p>
            )}
            <button
              type="button"
              disabled={!canSubmit}
              aria-busy={accBusy}
              onClick={() => void accAction(() => accountRegister(accEmail, accPassword), '注册成功，请登录')}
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
                      onClick={() =>
                        setAccMsg({
                          ok: false,
                          text: '解绑需要登录态：请先在对应设备上退出登录或解绑，再回来登录本设备。',
                        })
                      }
                      className="flex-none text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-danger disabled:opacity-45"
                    >
                      解绑
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Later>登录只解锁云服务（同步与分享）。编辑、搜索、图谱与自带 Key 的 AI 永远无需登录，未登录不影响任何本地功能。</Later>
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
