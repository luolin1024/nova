// 运行：node --test src/lib/contextMenu.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { clampMenuPos, menuItemsFor } from './contextMenu.ts'

test('右键菜单（N1/A1/T-84）：文件菜单含 移动到/收藏/历史版本/资源管理器/分享，收藏态切换文案', () => {
  const acts = menuItemsFor('file', { favorited: false, shareable: true }).map(i => i.action)
  assert.deepEqual(acts, ['open', 'rename', 'move', 'trash', 'copylink', 'favorite', 'versions', 'reveal', 'cite', 'share'])
  assert.equal(menuItemsFor('file', { favorited: true, shareable: true }).find(i => i.action === 'unfavorite')?.label, '取消收藏')
  assert.equal(menuItemsFor('file', { favorited: false, shareable: true }).find(i => i.action === 'favorite')?.label, '收藏')
})

test('右键菜单（N1/A1）：文件夹菜单含 移动到/资源管理器，无 收藏/历史版本/文件专属项', () => {
  const acts = menuItemsFor('dir', { favorited: false }).map(i => i.action)
  assert.deepEqual(acts, ['createDoc', 'createDir', 'rename', 'move', 'trash', 'reveal', 'cite'])
})

test('右键菜单（T-84）：分享项只对文件且登录态（shareable）出现', () => {
  assert.equal(menuItemsFor('file', { favorited: false }).some(i => i.action === 'share'), false, '未登录（shareable 缺省）不出分享项')
  assert.equal(menuItemsFor('dir', { favorited: false, shareable: true }).some(i => i.action === 'share'), false, '文件夹无分享项')
  assert.equal(menuItemsFor('file', { favorited: false, shareable: true }).find(i => i.action === 'share')?.label, '分享…')
})

test('右键菜单定位：跟随鼠标并夹回视口，贴边不偏出屏幕（菜单加高后仍夹回）', () => {
  assert.deepEqual(clampMenuPos(100, 80, 1280, 800), { x: 100, y: 80 }, '视口内原样')
  assert.deepEqual(clampMenuPos(1270, 30, 1280, 800), { x: 1280 - 190 - 4, y: 30 }, '右缘夹回')
  assert.deepEqual(clampMenuPos(100, 798, 1280, 800), { x: 100, y: 800 - 320 - 4 }, '下缘夹回')
  assert.deepEqual(clampMenuPos(-5, -5, 1280, 800), { x: 4, y: 4 }, '负坐标夹回 4px 边距')
})
