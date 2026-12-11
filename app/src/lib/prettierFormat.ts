/**
 * prettier 封装（ADR-047）：手动格式化 + 可选保存时执行。
 * standalone ESM 按需动态加载（一次性，之后复用）；加载或解析失败原样返回，绝不因格式化阻断保存。
 */

type Format = (md: string) => Promise<string>

let loader: Promise<Format> | null = null

function load(): Promise<Format> {
  loader ??= (async () => {
    const [prettier, markdown, yaml] = await Promise.all([
      import('prettier'),
      import('prettier/plugins/markdown'),
      import('prettier/plugins/yaml'),
    ])
    // proseWrap=preserve：不重排正文行宽，只整结构
    return md => prettier.format(md, { parser: 'markdown', plugins: [markdown, yaml], proseWrap: 'preserve' })
  })()
  return loader
}

/** 格式化 Markdown（含 frontmatter）；任何失败原样返回 */
export async function formatMarkdown(md: string): Promise<string> {
  try {
    const run = await load()
    return await run(md)
  } catch {
    return md
  }
}
