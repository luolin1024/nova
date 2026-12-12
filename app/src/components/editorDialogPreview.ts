/**
 * T-42「对话框内实时预览」：设置 editor_dialog_preview 打开（默认关）后，插入链接
 * （Crepe 链接气泡）与插入图片（image-block / image-inline 的上传态）对话框里输入地址时，
 * 输入框下方实时渲染一个小预览区，随输入防抖 300ms。
 * DOM 级注入：这两个对话框是 Crepe 的 Vue 组件（链接气泡悬浮层 / 空图片节点的 node view），
 * 不在装饰机制够得到的文档流里，预览节点挂到对话框根部绝对定位在下方，随容器一起销毁。
 * 事件模型：root 级捕获 input（输入事件必经此处，开关在键入时实时判定，无需额外订阅）+
 * MutationObserver 只管对话框挂载 / 卸载时的箱体清理。图片相对路径经 toAssetUrl 归一
 * （与正文同一 nova-asset 管线）；预览接管期间隐藏 Crepe 自带的 .image-preview
 * （它对相对路径加载不出来，避免双预览）。
 */

const DEBOUNCE_MS = 300
/** 图片对话框的输入（块级 .milkdown-image-block / 行内 .milkdown-image-upload）与链接气泡的输入 */
const DIALOG_INPUT_SEL =
  '.milkdown-image-block input.link-input-area, .milkdown-image-upload input.link-input-area, .milkdown-link-edit input.input-area'
/** 疑似图片地址：data: 图片或常见图片扩展名（链接对话框遇到它也渲染成图预览） */
const IMG_SRC_RE = /^(data:image\/|\S+\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)(?:$|[?#]))/i

export interface DialogPreviewOptions {
  /** 设置开关的实时读取（设置面板随时切换，无需重建编辑器） */
  enabled: () => boolean
  /** 相对路径 → 可加载 URL（nova-asset）；其余原样 */
  resolveSrc: (src: string) => string
}

interface PreviewBox {
  el: HTMLDivElement
  timer: number
  host: Element | null
}

export function attachDialogPreview(root: HTMLElement, opts: DialogPreviewOptions): () => void {
  const boxes = new Map<HTMLInputElement, PreviewBox>()

  function render(input: HTMLInputElement): void {
    const state = boxes.get(input)
    if (!state) return
    const box = state.el
    const value = input.value.trim()
    box.textContent = ''
    box.classList.remove('nova-dialog-preview-err')
    box.style.display = value ? '' : 'none'
    if (!value) return
    if (input.matches('input.link-input-area') || IMG_SRC_RE.test(value)) {
      const img = document.createElement('img')
      img.className = 'nova-dialog-preview-img'
      img.alt = '预览'
      img.src = opts.resolveSrc(value)
      img.onerror = () => {
        box.textContent = '无法加载该图片地址'
        box.classList.add('nova-dialog-preview-err')
      }
      box.appendChild(img)
      return
    }
    // 链接：按正文链接的最终样式渲染一枚锚样预览（不做外网抓取——CSP connect-src 封死，输入时也不该出网）
    const a = document.createElement('span')
    a.className = 'nova-dialog-preview-link'
    a.textContent = value
    box.appendChild(a)
  }

  function setup(input: HTMLInputElement): void {
    if (boxes.has(input)) return
    const el = document.createElement('div')
    el.className = 'nova-dialog-preview'
    el.style.display = 'none'
    const host = input.closest('.milkdown-link-edit, .milkdown-image-block, .milkdown-image-inline')
    const state: PreviewBox = { el, timer: 0, host }
    host?.appendChild(el)
    host?.classList.add('nova-preview-anchor')
    // 隐藏 Crepe 自带图预览（仅图片对话框有）
    input.closest('.image-edit, .empty-image-inline')?.classList.add('nova-preview-on')
    boxes.set(input, state)
  }

  function teardown(input: HTMLInputElement): void {
    const state = boxes.get(input)
    if (!state) return
    window.clearTimeout(state.timer)
    state.el.remove()
    state.host?.classList.remove('nova-preview-anchor')
    state.host = null
    boxes.delete(input)
  }

  // 输入走 root 捕获：键入时刻才判定开关并挂箱体，设置中途打开也能即刻生效
  const onInput = (e: Event) => {
    const t = e.target
    if (!(t instanceof HTMLInputElement) || !t.matches(DIALOG_INPUT_SEL)) return
    if (!opts.enabled()) {
      teardown(t)
      return
    }
    setup(t)
    const state = boxes.get(t)
    if (!state) return
    window.clearTimeout(state.timer)
    state.timer = window.setTimeout(() => render(t), DEBOUNCE_MS)
  }

  // 对话框卸载（确认链接 / 重渲染）时摘箱体，防泄漏
  const mo = new MutationObserver(() => {
    for (const input of [...boxes.keys()]) {
      if (!input.isConnected) teardown(input)
    }
  })
  root.addEventListener('input', onInput, true)
  mo.observe(root, { childList: true, subtree: true })
  return () => {
    root.removeEventListener('input', onInput, true)
    mo.disconnect()
    for (const input of [...boxes.keys()]) teardown(input)
  }
}
