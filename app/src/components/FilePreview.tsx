import { useEffect, useRef, useState } from 'react'
import { backend, type VisibleFileData } from '../lib/backend'
import { previewKind, previewTitle } from '../lib/fileTypes'

/**
 * 非 md 可见类型的预览视图（六项打磨 2026-12-06）：图片内建、pdf 懒加载 pdf.js、txt 只读、
 * docx 懒加载 mammoth、xlsx 懒加载 SheetJS。本组件整体是惰性 chunk（App 里 React.lazy），
 * 三个预览器依赖也只在各自的分支里动态 import——主包零增长。
 * 顶部提供「插入相对路径链接」：向当前编辑器写 markdown 链接（无激活笔记时禁用）。
 */
export default function FilePreview({
  root,
  path,
  canInsert,
  onInsertLink,
}: {
  root: string
  path: string
  canInsert: boolean
  onInsertLink(): void | Promise<void>
}) {
  const kind = previewKind(path, undefined)
  const [data, setData] = useState<VisibleFileData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [inserting, setInserting] = useState(false)

  useEffect(() => {
    let alive = true
    setData(null)
    setError(null)
    backend
      .readVisibleFile(root, path)
      .then(d => alive && setData(d))
      .catch(e => alive && setError(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
    }
  }, [root, path])

  return (
    <div className="mx-auto flex h-full max-w-measure flex-col px-7.5 pb-30 pt-8.5">
      <div className="flex flex-none items-center justify-between gap-3 pb-3">
        <h2 className="min-w-0 truncate text-headline font-semibold text-ink" title={path}>
          {previewTitle(path)}
          <span className="ml-2 text-caption font-normal text-faint">{kind === 'txt' ? '只读预览' : '预览'}</span>
        </h2>
        <button
          type="button"
          disabled={!canInsert || inserting}
          title={canInsert ? '把指向本文件的 markdown 链接写进当前笔记' : '先打开一篇笔记，再插入链接'}
          onClick={() => {
            setInserting(true)
            void Promise.resolve(onInsertLink()).finally(() => setInserting(false))
          }}
          className="flex-none rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
        >
          插入相对路径链接
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {error ? (
          <p role="alert" className="text-small text-danger">
            无法预览该文件：{error}
          </p>
        ) : !data ? (
          <p className="text-small text-faint">读取中…</p>
        ) : (
          <PreviewBody data={data} />
        )}
      </div>
    </div>
  )
}

function bytesOf(base64: string): Uint8Array {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

function PreviewBody({ data }: { data: VisibleFileData }) {
  switch (data.kind) {
    case 'image':
      return <img src={`data:${data.mime};base64,${data.data}`} alt={data.name} className="max-h-full max-w-full object-contain" />
    case 'txt':
      return <pre className="whitespace-pre-wrap break-words font-body text-body leading-relaxed text-ink">{new TextDecoder().decode(bytesOf(data.data))}</pre>
    case 'pdf':
      return <PdfView data={data} />
    case 'docx':
      return <DocxView data={data} />
    case 'xlsx':
      return <XlsxView data={data} />
  }
}

/** pdf.js（懒加载）：逐页渲染进 canvas；worker 与主库同版本，经 vite 静态资源解析 */
function PdfView({ data }: { data: VisibleFileData }) {
  const host = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    let cleanup: (() => void) | null = null
    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist')
        pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
        const task = pdfjs.getDocument({ data: bytesOf(data.data) })
        const doc = await task.promise
        if (!alive) return
        const container = host.current
        if (!container) return
        for (let n = 1; n <= doc.numPages; n++) {
          const page = await doc.getPage(n)
          const scale = Math.min(1.5, (container.clientWidth - 8) / page.getViewport({ scale: 1 }).width)
          const viewport = page.getViewport({ scale: Math.max(0.4, scale) })
          const canvas = document.createElement('canvas')
          canvas.className = 'mx-auto mb-3 block max-w-full border border-line-soft bg-white shadow-card'
          canvas.height = viewport.height
          canvas.width = viewport.width
          container.appendChild(canvas)
          await page.render({ canvas, viewport }).promise
        }
        cleanup = () => {
          container.replaceChildren()
          void task.destroy()
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      alive = false
      cleanup?.()
    }
  }, [data])
  if (error) return <p role="alert" className="text-small text-danger">无法预览该文件：{error}</p>
  return <div ref={host} aria-label="PDF 预览" />
}

/** mammoth（懒加载）：docx → HTML 富文本预览（用户自己的文件，产物不做二次加工） */
function DocxView({ data }: { data: VisibleFileData }) {
  const [html, setHtml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void import('mammoth')
      .then(mammoth => mammoth.convertToHtml({ arrayBuffer: bytesOf(data.data).buffer as ArrayBuffer }))
      .then(r => alive && setHtml(r.value))
      .catch(e => alive && setError(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
    }
  }, [data])
  if (error) return <p role="alert" className="text-small text-danger">无法预览该文件：{error}</p>
  if (html === null) return <p className="text-small text-faint">解析中…</p>
  return <div className="prose-docx text-body leading-relaxed text-ink" dangerouslySetInnerHTML={{ __html: html }} />
}

/** SheetJS 精简（懒加载）：xlsx → 逐工作表 HTML 表格（只读） */
function XlsxView({ data }: { data: VisibleFileData }) {
  const [tables, setTables] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const XLSX = await import('xlsx')
        const book = XLSX.read(bytesOf(data.data), { type: 'array' })
        if (alive) setTables(book.SheetNames.map(name => XLSX.utils.sheet_to_html(book.Sheets[name])))
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      alive = false
    }
  }, [data])
  if (error) return <p role="alert" className="text-small text-danger">无法预览该文件：{error}</p>
  if (tables === null) return <p className="text-small text-faint">解析中…</p>
  return (
    <>
      {tables.map((html, i) => (
        <div key={i} className="mb-4 overflow-auto" dangerouslySetInnerHTML={{ __html: html }} />
      ))}
    </>
  )
}
