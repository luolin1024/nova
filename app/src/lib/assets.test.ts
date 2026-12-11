// 运行：node --test src/lib/assets.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { ASSET_URL_RE, decodeAssetUrl, encodeMdTarget, isRelativeImageSrc, mdHrefTarget, stripAssetUrls, toAssetUrl } from './assets.ts'

test('encodeMdTarget：只编码破坏形状的字符，中文原样保留（与 Rust md_encode_target 同集合）', () => {
  assert.equal(encodeMdTarget('a b/笔记 (1).md'), 'a%20b/笔记%20%281%29.md')
  assert.equal(encodeMdTarget('50%off#a'), '50%25off%23a')
  assert.equal(encodeMdTarget('普通.md'), '普通.md')
})

test('mdHrefTarget：库内 .md 归一化，外部/绝对/非 md 排除（PRD 边界）', () => {
  assert.equal(mdHrefTarget('甲.md'), '甲')
  assert.equal(mdHrefTarget('a/b/乙.md#标题'), 'a/b/乙#标题')
  assert.equal(mdHrefTarget('a%20b/%E4%B8%99.md'), 'a b/丙', '百分号解码后入库')
  assert.equal(mdHrefTarget('https://example.com/x.md'), null)
  assert.equal(mdHrefTarget('http://example.com/甲.md'), null)
  assert.equal(mdHrefTarget('mailto:a@b.c'), null)
  assert.equal(mdHrefTarget('nova-asset://x.png'), null)
  assert.equal(mdHrefTarget('data:image/png;base64,AA'), null)
  assert.equal(mdHrefTarget('/abs/x.md'), null)
  assert.equal(mdHrefTarget('a\\b/x.md'), null)
  assert.equal(mdHrefTarget('C:/x.md'), null)
  assert.equal(mdHrefTarget('img.png'), null, '非 .md 扩展名排除')
  assert.equal(mdHrefTarget('../x.md'), null, '`..` 段排除')
  assert.equal(mdHrefTarget(''), null)
})

test('toAssetUrl / decodeAssetUrl：往返一致，?v= 缓存戳剥掉，非协议 URL 原样返回', () => {
  const url = toAssetUrl('attachments/a b.png')
  assert.equal(url, 'http://nova-asset.localhost/attachments/a%20b.png')
  assert.equal(decodeAssetUrl(url), 'attachments/a b.png')
  assert.equal(decodeAssetUrl(`${url}?v=123`), 'attachments/a b.png', '缓存戳不进路径')
  assert.equal(decodeAssetUrl(toAssetUrl('图片/中文名.webp')), '图片/中文名.webp')
  assert.equal(decodeAssetUrl('attachments/x.png'), 'attachments/x.png', '非协议 URL 原样返回')
})

test('stripAssetUrls：序列化前把两种形状（](url) 与 src="url"）一起还原', () => {
  const md = `![](http://nova-asset.localhost/attachments/a%20b.png?v=9) 与 <img src="http://nova-asset.localhost/图片/x.webp" width="300">`
  assert.equal(
    stripAssetUrls(md),
    '![](attachments/a b.png) 与 <img src="图片/x.webp" width="300">',
    'Markdown 落盘回到库内相对路径',
  )
  assert.equal(ASSET_URL_RE.test(toAssetUrl('a.png')), true)
})

test('isRelativeImageSrc：库内相对图走转换，协议与绝对来源不动', () => {
  for (const s of ['img.png', 'attachments/a.PNG', 'sub/图.webp', 'a.jpeg', 'x.avif']) {
    assert.equal(isRelativeImageSrc(s), true, s)
  }
  for (const s of ['', 'https://x/a.png', 'http://x/a.png', 'data:image/png;base64,AA', 'blob:uuid', 'nova-asset://a.png', '/abs/a.png', 'note.md']) {
    assert.equal(isRelativeImageSrc(s), false, s)
  }
})
