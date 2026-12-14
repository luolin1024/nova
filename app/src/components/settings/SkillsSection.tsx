import { useEffect, useRef, useState } from 'react'
import { WorkflowSection } from './WorkflowSection'
import { backend, type SkillView } from '../../lib/backend'
import { enabledSkills } from '../../lib/skills'
import { cls, toast } from '../../lib/store'
import { inputClass } from './shared'

const smallButton =
  'rounded-sm border border-line bg-paper px-2 py-1 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45'

const primaryButton =
  'rounded-sm border border-accent bg-accent px-2 py-1 text-caption text-accent-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:opacity-90 disabled:opacity-45'

/** 文件页签 + textarea 的技能编辑器（T-110）：编辑对象 = <库>/.nova/skills/<id> 用户副本。
 *  保存失败（SKILL.md 缺 frontmatter/name、路径非法）toast 提示、内容不落盘 */
function SkillEditor({ root, skill, onClose, onChanged }: { root: string; skill: SkillView; onClose(): void; onChanged(): void }) {
  const [files, setFiles] = useState<string[]>([])
  const [cur, setCur] = useState('')
  // buffers = 当前输入；saved = 已落盘内容（dirty 判定用）
  const [buffers, setBuffers] = useState<Record<string, string>>({})
  const savedRef = useRef<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [closeHint, setCloseHint] = useState(false)

  useEffect(() => {
    backend.skillsFiles(root, skill.id).then(fs => {
      setFiles(fs)
      setCur(fs.find(f => f === 'SKILL.md') ?? fs[0] ?? '')
    }).catch(e => toast(e instanceof Error ? e.message : String(e)))
  }, [root, skill.id])

  // 切页签：该文件还没载入过就载入（buffers 里已有未保存输入则不覆盖）
  useEffect(() => {
    if (!cur || buffers[cur] !== undefined) return
    backend.skillsReadFile(root, skill.id, cur)
      .then(text => {
        savedRef.current[cur] = text
        setBuffers(b => ({ ...b, [cur]: text }))
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
    // buffers 只做「已载入」判定，刻意不进依赖
  }, [cur, root, skill.id])

  const dirty = files.some(f => buffers[f] !== undefined && buffers[f] !== savedRef.current[f])

  /** dirty 时第一次点关留人，第二次才放行（丢稿需两次明确动作） */
  const tryClose = () => {
    if (dirty && !closeHint) {
      setCloseHint(true)
      return
    }
    onClose()
  }

  const save = async () => {
    if (!cur) return
    setSaving(true)
    try {
      await backend.skillsWriteFile(root, skill.id, cur, buffers[cur] ?? '')
      savedRef.current[cur] = buffers[cur] ?? ''
      setSaving(false)
      onChanged()
    } catch (e) {
      setSaving(false)
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    // 全屏遮罩的对话框（编辑器不能像 FloatCard 一样点外即关——误触丢稿）
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-6" role="dialog" aria-modal="true" aria-label={`编辑技能 ${skill.name}`}>
      <div
        className="flex max-h-full w-full max-w-2xl flex-col rounded-lg border border-line bg-paper shadow-card"
        onKeyDown={e => {
          if (e.key === 'Escape' && (e.target as HTMLElement).tagName !== 'TEXTAREA') tryClose()
        }}
      >
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <h3 className="text-label font-semibold text-ink">编辑技能：{skill.name}</h3>
          <span className="rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-faint">库级副本（.nova/skills）</span>
          <button type="button" onClick={tryClose} className={cls(smallButton, 'ml-auto')}>关闭</button>
        </div>
        {files.length > 0 ? (
          <>
            <div className="flex flex-wrap gap-1 border-b border-line px-4 py-2" role="tablist" aria-label="技能文件">
              {files.map(f => (
                <button key={f} type="button" role="tab" aria-selected={cur === f} onClick={() => setCur(f)}
                  className={cls('rounded-sm px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                    cur === f ? 'border border-accent font-medium text-accent-ink' : 'border border-transparent text-muted hover:text-accent-ink')}>
                  {f}
                  {buffers[f] !== undefined && buffers[f] !== savedRef.current[f] && <span className="ml-1 text-warning">•</span>}
                </button>
              ))}
            </div>
            <textarea
              value={buffers[cur] ?? ''}
              onChange={e => setBuffers(b => ({ ...b, [cur]: e.target.value }))}
              spellCheck={false}
              aria-label={`编辑 ${cur}`}
              className="min-h-80 flex-1 resize-none border-0 bg-paper px-4 py-3 font-mono text-small leading-relaxed text-ink outline-none"
            />
            <div className="flex items-center gap-2 border-t border-line px-4 py-3">
              <span className="text-caption text-faint">{dirty ? '有未保存的修改' : '已保存'}</span>
              {closeHint && <span className="text-caption text-warning">未保存的修改将丢弃：再点一次「关闭」放弃，或「保存」落盘</span>}
              <button type="button" onClick={tryClose} className={cls(smallButton, 'ml-auto')}>关闭</button>
              <button type="button" onClick={() => void save()} disabled={saving || !dirty} className={primaryButton}>保存</button>
            </div>
          </>
        ) : (
          <p className="px-4 py-6 text-caption text-faint">正在列副本文件…</p>
        )}
      </div>
    </div>
  )
}

const ENTRY_LABEL: Record<string, string> = {
  prompt: '提示词',
  workflow: '工作流',
  tool_allowlist: '工具白名单',
}

/** 目录发现技能（skills 交互重做 PRD 裁定 4）的来源徽标：放入即装即启用、删除即卸载（零按钮） */
const ORIGIN_LABEL: Record<string, string> = {
  vault_pi: '库级 .pi/skills',
  vault_agent: '库级 .agent/skills',
  vault_nova: '库级 .nova/skills',
  global_pi: '全局 .pi/skills',
  global_agent: '全局 .agent/skills',
}

const isDirSkill = (s: SkillView) => s.origin.startsWith('vault_') || s.origin.startsWith('global_')

/** 设置 → 扩展：技能（N3b / 14 号 §9）。本地技能只有文件夹导入（市场与签名按 ADR-052 后置）；
 *  `.pi/.agent` 目录发现的技能只读展示（零按钮），装/停/卸仅对导入技能。改动后派发
 *  nova:skills-changed，AI 坞补全面板即时重建（0m CR① 同一刷新通道） */
export function SkillsSection({ root }: { root: string | null }) {
  const [list, setList] = useState<{ skills: SkillView[]; errors: string[] } | null>(null)
  const [tab, setTab] = useState<'skills' | 'workflows'>('skills')
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // T-110：「有新版」徽标（内置包版本 > 副本版本），只查库级用户副本行
  const [newer, setNewer] = useState<Record<string, boolean>>({})
  const [editing, setEditing] = useState<SkillView | null>(null)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')

  const refresh = () => {
    backend
      .skillsList(root)
      .then(async list => {
        setList(list)
        const flags: Record<string, boolean> = {}
        if (root) {
          for (const s of list.skills) {
            if (s.origin === 'vault_nova' && !s.shadowed) {
              flags[s.id] = await backend.skillsNewerVersion(root, s.id).catch(() => false)
            }
          }
        }
        setNewer(flags)
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  useEffect(refresh, [root])

  /** 改动落盘后：设置页自身刷新（AI 坞补全面板由 Rust 广播的 skills-changed 事件驱动重建） */
  const afterChange = () => {
    refresh()
  }

  const install = async () => {
    setError(null)
    try {
      const path = await backend.skillsPickFolder()
      if (!path) return
      await backend.skillsInstall(path)
      afterChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  /** T-110：一键直达编辑器——副本不存在先由 Rust 复制（幂等），再开编辑器。无库不能落副本 */
  const edit = async (s: SkillView) => {
    setError(null)
    if (!root) {
      toast('打开知识库后才能编辑技能（副本存在库里）')
      return
    }
    try {
      await backend.skillsEditCopy(root, s.id)
      setEditing(s)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  const create = async () => {
    setError(null)
    if (!root) {
      toast('打开知识库后才能新建技能')
      return
    }
    try {
      const id = await backend.skillsNew(root, newName, newDesc)
      setCreating(false)
      setNewName('')
      setNewDesc('')
      afterChange()
      // 直达编辑器：新建完立即编辑刚创建的骨架
      const row = await backend.skillsList(root)
      const made = row.skills.find(s => s.id === id && s.origin === 'vault_nova')
      if (made) setEditing(made)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  /** 弃用副本跟新版：删库级副本（回到内置/原版）；两次点击确认（删的是用户改动） */
  const discard = async (id: string) => {
    if (confirmDiscard !== id) {
      setConfirmDiscard(id)
      return
    }
    setConfirmDiscard(null)
    setError(null)
    try {
      await backend.skillsDiscardCopy(root!, id)
      afterChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const toggle = async (s: SkillView) => {
    setError(null)
    try {
      await backend.skillsSetEnabled(s.id, !s.enabled)
      afterChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const remove = async (id: string) => {
    if (confirmRemove !== id) {
      setConfirmRemove(id)
      return
    }
    setConfirmRemove(null)
    setError(null)
    try {
      await backend.skillsUninstall(id)
      afterChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const enabled = enabledSkills(list)

  return (
    <div>
      {/* T-61：skills 面板的「工作流」页签（技能列表 | 技能编排工作流） */}
      <div className="flex items-center gap-1 pb-1" role="tablist" aria-label="技能面板页签">
        {(['skills', 'workflows'] as const).map(t => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={cls(smallButton, tab === t && 'border-accent font-medium text-accent-ink')}
          >
            {t === 'skills' ? '技能' : '工作流'}
          </button>
        ))}
      </div>
      {tab === 'workflows' ? (
        <WorkflowSection root={root} />
      ) : (
        <>
      <div className="flex items-center justify-between pb-2 pt-1">
        <h3 className="text-label font-semibold text-faint">技能（给 AI 助手装的提示词模板）</h3>
        <div className="flex flex-none items-center gap-1.5">
          <button type="button" onClick={() => { setCreating(v => !v); setError(null) }} className={smallButton}>
            新建技能
          </button>
          <button type="button" onClick={() => void install()} className={smallButton}>
            导入技能文件夹
          </button>
        </div>
      </div>

      {creating && (
        <div className="mb-3 rounded-lg border border-line bg-paper-deep p-3">
          <div className="flex flex-col gap-2">
            <input className={inputClass} placeholder="技能名称（如：周报助手）" value={newName} onChange={e => setNewName(e.target.value)} aria-label="新技能名称" />
            <input className={inputClass} placeholder="描述（可选）" value={newDesc} onChange={e => setNewDesc(e.target.value)} aria-label="新技能描述" />
            <div className="flex items-center gap-1.5">
              <span className="text-caption text-faint">创建后直接进入编辑器写提示词</span>
              <button type="button" onClick={() => void create()} disabled={!newName.trim()} className={cls(primaryButton, 'ml-auto')}>
                创建并编辑
              </button>
              <button type="button" onClick={() => setCreating(false)} className={smallButton}>取消</button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="pb-2 text-caption text-danger">
          {error}
        </p>
      )}

      {list !== null && list.skills.length === 0 && list.errors.length === 0 && (
        <p className="py-2 text-small leading-relaxed text-faint">
          还没有技能。导入一个本地技能文件夹（内含 SKILL.md），或把含 SKILL.md 的文件夹放进 库/.pi/skills/（即装即用）。
        </p>
      )}

      {list?.errors.length ? (
        <p role="alert" className="mb-2 rounded-sm border border-line bg-warning-soft px-2.5 py-1.5 text-caption leading-relaxed text-warning">
          {list.errors.length} 个技能文件夹加载失败，已跳过：
          {list.errors.join('；')}
        </p>
      ) : null}

      <div>
        {list?.skills.map(s => (
          <div key={`${s.origin}/${s.id}`} className="border-b border-line-soft py-3 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 truncate text-body-lg text-ink">{s.name}</span>
              {s.version && (
                <span className="flex-none text-caption text-faint" title="清单里的版本号">
                  v{s.version}
                </span>
              )}
              <span className="flex-none rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-faint">
                {ENTRY_LABEL[s.entry_type] ?? s.entry_type}
              </span>
              {s.origin === 'vault_nova' && !s.shadowed ? (
                // T-110 库级用户副本：编辑 + （有新版时）弃用副本跟新版
                <span className="ml-auto flex flex-none items-center gap-1.5">
                  {newer[s.id] && (
                    <span className="flex-none rounded-full border border-warning bg-warning-soft px-1.5 py-0.5 text-caption text-warning" title="内置模板已出新版本">
                      有新版
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void discard(s.id)}
                    title={newer[s.id] ? '删除库级副本，回到内置新版' : '删除这个技能（不可恢复）'}
                    className={cls(
                      'rounded-sm border px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                      confirmDiscard === s.id ? 'border-danger font-medium text-danger' : 'border-line bg-paper text-muted hover:border-accent hover:text-accent-ink',
                    )}
                  >
                    {newer[s.id] ? (confirmDiscard === s.id ? '再点一次确认弃用' : '弃用副本跟新版') : confirmDiscard === s.id ? '再点一次确认删除' : '删除'}
                  </button>
                  <button type="button" onClick={() => void edit(s)} className={smallButton}>编辑</button>
                </span>
              ) : isDirSkill(s) ? (
                // 目录发现技能（PRD 裁定 4）：零按钮、恒启用、不进 skills-state.json
                <span className="ml-auto flex-none rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-faint" title="放入即装即启用，删除即卸载，免重启">
                  {ORIGIN_LABEL[s.origin] ?? s.origin}
                </span>
              ) : (
                <span className="ml-auto flex flex-none items-center gap-1.5">
                  <button type="button" onClick={() => void edit(s)} className={smallButton}>编辑</button>
                  {s.origin !== 'builtin' && (
                  <button
                    type="button"
                    onClick={() => void remove(s.id)}
                    className={cls(
                      'rounded-sm border px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                      confirmRemove === s.id ? 'border-danger font-medium text-danger' : 'border-line bg-paper text-muted hover:border-accent hover:text-accent-ink',
                    )}
                  >
                    {confirmRemove === s.id ? '再点一次确认删除' : '删除'}
                  </button>
                  )}
                  <label className="text-caption text-muted">
                    <input type="checkbox" checked={s.enabled} onChange={() => void toggle(s)} className="ml-1 accent-(--nova-color-accent-default)" />
                    {s.enabled ? '已启用' : '已停用'}
                  </label>
                </span>
              )}
            </div>
            <p className="mt-1 text-small leading-relaxed text-faint">
              {s.shadowed ? '被同名覆盖：生效的是更高优先级来源那份。' : ''}
              {s.description}
              {s.triggers.length > 0 && `（触发词：${s.triggers.join('、')}）`}
              {s.pinyin.length > 0 && `（拼音别名：${s.pinyin.join('、')}）`}
              {s.inputs.length > 0 && `（参数：${s.inputs.map(i => i.label || i.name).join('、')}）`}
            </p>
          </div>
        ))}
      </div>
      <p className="pt-2 text-caption text-faint">
        技能只产出提示词与工具白名单，不运行任何脚本；在 AI 坞输入 / 唤起，选中的技能只在那一轮生效，白名单外的工具本轮不可调用，
        写类工具仍会逐次确认。当前 {enabled.length} 个已启用。
      </p>
        </>
      )}
      {editing && root && (
        <SkillEditor root={root} skill={editing} onClose={() => setEditing(null)} onChanged={afterChange} />
      )}
    </div>
  )
}
