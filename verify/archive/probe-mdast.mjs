import { fromMarkdown } from 'file:///C:/Users/jasper.luo/.omp/wt/td5a47ed3f/m/app/node_modules/.pnpm/mdast-util-from-markdown@2.1.0/node_modules/mdast-util-from-markdown/index.js'

const src = '正文[^1]与[^note]引用。\n\n[^1]: 这是脚注内容说明\n[^note]: 单词\n\n# 标题一\n\n## 标题二\n\n[toc]'
const t = fromMarkdown(src)
const walk = (n, d) => {
  console.log(' '.repeat(d) + n.type + (n.value != null ? ' ' + JSON.stringify(n.value.slice(0, 40)) : '') + (n.identifier != null ? ' id=' + n.identifier : ''))
  ;(n.children || []).forEach(c => walk(c, d + 1))
}
walk(t, 0)
