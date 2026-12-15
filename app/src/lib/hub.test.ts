// 运行：node --test src/lib/hub.test.ts
// T-27 Information Hub 纯函数核心：feed/仓库解析、去重哈希、文件命名、笔记体、源配置校验
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  dedupe,
  fileNameFor,
  fnv1a,
  githubEndpoints,
  htmlToText,
  itemHash,
  knownHashes,
  noteBody,
  parseFeed,
  pullSource,
  parseGithubIssues,
  parseGithubReleases,
  parseSources,
  sanitizeTitle,
  sourceDir,
} from './hub.ts'

test('fnv1a 稳定且 8 位十六进制（空串 = FNV-1a 偏移基）', () => {
  assert.equal(fnv1a(''), '811c9dc5')
  assert.equal(fnv1a('hello'), fnv1a('hello'))
  assert.notEqual(fnv1a('a'), fnv1a('b'))
  assert.match(fnv1a('示例'), /^[0-9a-f]{8}$/)
})

test('sanitizeTitle 剔除 Windows 保留字符与控制字符、折叠空白、去尾点、截 48 字', () => {
  assert.equal(sanitizeTitle('a<b>c:"d/e\\f|g?h*i'), 'a b c d e f g h i')
  assert.equal(sanitizeTitle('标题.. '), '标题')
  assert.equal(sanitizeTitle('  多   空格  '), '多 空格')
  assert.equal(sanitizeTitle('x'.repeat(60)), 'x'.repeat(48))
  assert.equal(sanitizeTitle('???'), '无题')
})

test('parseFeed 解析 RSS 2.0：CDATA 标题、description HTML、guid 优先', () => {
  const xml = `<?xml version="1.0"?><rss><channel>
    <item>
      <title><![CDATA[ 第一篇 &amp; 标题 ]]></title>
      <link>https://blog.example/post-1</link>
      <guid isPermaLink="false">urn:post-1</guid>
      <pubDate>Thu, 11 Dec 2026 08:00:00 GMT</pubDate>
      <description><![CDATA[<p>正文 <b>加粗</b></p><script>alert(1)</script>]]></description>
    </item>
  </channel></rss>`
  const items = parseFeed(xml)
  assert.equal(items.length, 1)
  assert.equal(items[0]!.guid, 'urn:post-1')
  assert.equal(items[0]!.link, 'https://blog.example/post-1')
  assert.equal(items[0]!.title, '第一篇 & 标题')
  assert.match(items[0]!.content, /正文 <b>加粗<\/b>/)
  assert.match(items[0]!.content, /alert/, 'parseFeed 保原文，script 剥离在 htmlToText')
})

test('parseFeed 解析 Atom：link href 取址、id 作 guid、content 优先 summary', () => {
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <id>tag:example,2026:1</id>
      <title>原子条目</title>
      <link rel="alternate" href="https://a.example/1"/>
      <updated>2026-12-11T08:00:00Z</updated>
      <summary>摘要</summary>
      <content>全文</content>
    </entry>
  </feed>`
  const items = parseFeed(xml)
  assert.equal(items.length, 1)
  assert.equal(items[0]!.guid, 'tag:example,2026:1')
  assert.equal(items[0]!.link, 'https://a.example/1')
  assert.equal(items[0]!.content, '全文')
  assert.equal(items[0]!.date, '2026-12-11T08:00:00Z')
})

test('去重：已知哈希与同批内部重复都合并', () => {
  const a = { guid: 'g1', link: 'https://x/1', title: '甲', date: '', content: '' }
  const b = { guid: 'g2', link: 'https://x/2', title: '乙', date: '', content: '' }
  const a2 = { ...a, link: 'https://mirror.example/1', title: '甲（镜像同 guid）' }
  assert.deepEqual(dedupe([a, b], new Set()), [a, b])
  assert.deepEqual(dedupe([a], knownHashes([fileNameFor(a), '用户笔记.md'])), [])
  assert.deepEqual(dedupe([a, a2], new Set()).map(i => i.guid), ['g1'], '同批内同 guid 合并')
  // 改名不重收：guid 相同、title 变化 → 同一哈希
  const renamed = { ...a, title: '甲（改题）' }
  assert.deepEqual(dedupe([renamed], knownHashes([fileNameFor(a)])), [])
})

test('itemHash 优先 guid，缺省回落 link 再 title', () => {
  assert.equal(itemHash({ guid: 'g', link: 'l', title: 't' }), fnv1a('g'))
  assert.equal(itemHash({ guid: '', link: 'l', title: 't' }), fnv1a('l'))
  assert.equal(itemHash({ guid: '', link: '', title: 't' }), fnv1a('t'))
})

test('knownHashes 只认 `<hash8> ` 前缀文件名', () => {
  assert.deepEqual(knownHashes(['811c9dc5 笔记.md', '用户笔记.md', 'zzz 伪前缀.md']), new Set(['811c9dc5']))
})

test('fileNameFor 可安全作文件名且哈希前缀在首', () => {
  const name = fileNameFor({ guid: 'g1', link: 'https://x/1', title: 'a/b:c?' })
  assert.match(name, /^[0-9a-f]{8} a b c\.md$/)
})

test('htmlToText：script/style 连块删、块级换行、实体反转义、空行折叠', () => {
  assert.equal(htmlToText('<p>一</p><br/>二&nbsp;&amp; 三<style>x</style><script>y</script>'), '一\n\n二 & 三')
  assert.equal(htmlToText('a<h1>b</h1>c'), 'ab\nc')
})


test('parseGithubIssues：PR 剔除、缺链接丢弃、缺标题用 #number', () => {
  const issues = parseGithubIssues([
    { number: 1, title: '缺陷', html_url: 'https://github.com/a/b/issues/1', created_at: '2026-12-11T01:02:03Z', body: '内容' },
    { number: 2, title: 'PR 不算', html_url: 'https://github.com/a/b/pull/2', pull_request: { url: 'x' } },
    { number: 3, html_url: '' },
    '不是对象',
  ])
  assert.deepEqual(
    issues.map(i => i.title),
    ['缺陷'],
  )
  assert.equal(issues[0]!.date, '2026-12-11')
  const untitled = parseGithubIssues([{ number: 9, html_url: 'https://github.com/a/b/issues/9' }])
  assert.equal(untitled[0]!.title, '#9')
  assert.equal(parseGithubIssues('oops').length, 0)
})

test('parseGithubReleases：name 优先 tag_name，guid=link', () => {
  const rels = parseGithubReleases([
    { tag_name: 'v1.0.0', name: '首发版', html_url: 'https://github.com/a/b/releases/v1.0.0', published_at: '2026-12-10T00:00:00Z', body: '更新说明' },
    { html_url: 'https://github.com/a/b/releases/x', tag_name: 'v0.9.0' },
  ])
  assert.equal(rels[0]!.title, '首发版')
  assert.equal(rels[0]!.guid, rels[0]!.link)
  assert.equal(rels[1]!.title, 'v0.9.0')
  assert.equal(parseGithubReleases(null).length, 0)
})

test('noteBody：frontmatter 键值 + 截断 + 原文链接；RSS 正文剥 HTML', () => {
  const src = { kind: 'rss' as const, name: '博客' }
  const body = noteBody(src, { guid: 'g', link: 'https://x/1', title: '标题', date: '2026-12-11', content: '<p>正文</p>' })
  assert.match(body, /^---\nsource: RSS \/ 博客\nlink: https:\/\/x\/1\npublished: 2026-12-11\n---/)
  assert.match(body, /\n# 标题\n\n正文\n\n\[查看原文\]\(https:\/\/x\/1\)/)
  const long = noteBody(src, { guid: 'g', link: '', title: '长文', date: '', content: 'x'.repeat(4001) })
  assert.match(long, /（正文超长已截断）/)
  assert.equal(long.split('\n')[1], 'source: RSS / 博客')
  const gh = noteBody({ kind: 'github', name: 'a/b' }, { guid: 'g', link: 'https://github.com/a/b/1', title: '缺陷', date: '2026-12-11', content: '```js\nkeep(1)\n```' })
  assert.match(gh, /source: GitHub \/ a\/b/)
  assert.match(gh, /keep\(1\)/, 'GitHub 正文不剥 HTML')
})

test('githubEndpoints：owner/repo 出双端点，别的形状拒', () => {
  const eps = githubEndpoints(' foo/bar ')
  assert.equal(eps?.releases, 'https://api.github.com/repos/foo/bar/releases?per_page=10')
  assert.equal(eps?.issues, 'https://api.github.com/repos/foo/bar/issues?per_page=20&state=open')
  assert.equal(githubEndpoints('foo bar baz'), null)
  assert.equal(githubEndpoints('没有斜杠'), null)
  assert.equal(githubEndpoints('https://github.com/a/b'), null)
})

test('sourceDir：RSS/GitHub 分域', () => {
  assert.equal(sourceDir({ kind: 'rss', name: '博客', folder: '收集箱' }), '收集箱/RSS/博客')
  assert.equal(sourceDir({ kind: 'github', name: 'a-b', folder: '收集箱' }), '收集箱/GitHub/a-b')
})

test('parseSources：合法条目修正字段，非法丢弃，缺省补齐', () => {
  const sources = parseSources([
    { kind: 'rss', url: ' https://a.example/feed.xml ', minutes: 0, folder: '', name: '', id: 's1' },
    { kind: 'github', url: 'foo/bar', enabled: false },
    { kind: 'pdf', url: 'x' },
    { url: '缺 kind' },
    '垃圾',
    null,
  ])
  assert.equal(sources.length, 2)
  assert.deepEqual(
    sources.map(s => [s.id, s.kind, s.name, s.folder, s.minutes, s.enabled]),
    [
      ['s1', 'rss', 'a.example', '收集箱', 5, true],
      [fnv1a('foo/bar'), 'github', 'foo-bar', '收集箱', 30, false],
    ],
  )
  assert.equal(parseSources('不是数组').length, 0)
  assert.equal(parseSources([{ kind: 'rss', url: '' }]).length, 0, '空 url 丢弃')
})

// ---------- T-121 ④b：pullSource 编排（io 注入：fetch/listNames/saveNote 全替身） ----------

test('pullSource：取数 → 去重（文件名前缀哈希）→ 逐条落盘；已有条目不重复入库', async () => {
  const xml = '<?xml version="1.0"?><rss><channel>' +
    '<item><guid>g1</guid><title>第一篇</title><link>https://e.com/1</link><description>正文一</description></item>' +
    '<item><guid>g2</guid><title>第二篇</title><link>https://e.com/2</link><description>正文二</description></item>' +
    '</channel></rss>'
  const saved: string[] = []
  const io = {
    fetch: async (url: string) => {
      if (url !== 'https://e.com/feed.xml') throw new Error('意外地址：' + url)
      return { status: 200, body: xml }
    },
    listNames: async () => {
      // 生产契约 = 目标目录的文件名清单（去重键是文件名前缀哈希）
      const item = { guid: 'g1', link: 'https://e.com/1', title: '第一篇' }
      return [fileNameFor(item)]
    },
    saveNote: async (path: string) => {
      saved.push(path)
    },
  }
  const added = await pullSource({ id: 's1', kind: 'rss', url: 'https://e.com/feed.xml', name: '示例源', folder: '收集箱', minutes: 30, enabled: true }, io)
  assert.equal(added, 1, 'g1 已在库（去重），只收 g2')
  assert.equal(saved.length, 1)
  assert.match(saved[0], /^收集箱\/RSS\/示例源\//, '落进源目录')
  assert.match(saved[0], /第二篇\.md$/)
})

test('pullSource：GitHub 源并取 releases+issues，非 200 通道按空处理', async () => {
  const saved: string[] = []
  const eps = githubEndpoints('octocat/Hello-World')!
  const io = {
    fetch: async (url: string) =>
      url === eps.releases
        ? { status: 200, body: JSON.stringify([{ tag_name: 'v1.0', name: '首发', html_url: 'https://github.com/o/h/releases/v1', published_at: '2026-12-01T00:00:00Z', body: '说明' }]) }
        : { status: 500, body: 'boom' },
    listNames: async () => [] as string[],
    saveNote: async (path: string) => {
      saved.push(path)
    },
  }
  const added = await pullSource({ id: 's2', kind: 'github', url: 'octocat/Hello-World', name: 'hello', folder: '收集箱', minutes: 30, enabled: true }, io)
  assert.equal(added, 1, 'issues 500 按空处理，只收 release')
  assert.match(saved[0], /^收集箱\/GitHub\//)
})
