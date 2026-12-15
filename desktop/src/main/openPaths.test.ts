import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { isPathUnder, isNewWindowArgv, normalizeOsPath, openPathsFromArgv, parentDirOf } from './openPaths.ts'

// 仓库只在 Windows 上跑壳与安装链：路径字面量 win 风格，真实盘面用临时目录
const root = mkdtempSync(path.join(tmpdir(), 'nova-open-paths-'))
const dir = path.join(root, 'lib')
const file = path.join(root, 'a.md')
mkdirSync(dir)
writeFileSync(file, '# x')
after(() => rmSync(root, { recursive: true, force: true }))

const EXE = 'C:\\Program Files\\Nova\\Nova.exe'

test('openPathsFromArgv: 目录进 dirs、文件进 files（explorer 右键 / 关联双击的 argv 形态）', () => {
  assert.deepEqual(openPathsFromArgv([EXE, dir, file], EXE), { dirs: [dir], files: [file] })
})

test('openPathsFromArgv: 开关参数、exe 自身（大小写不敏感）、dev 的 `.`、不存在的路径全挡掉', () => {
  assert.deepEqual(
    openPathsFromArgv(['--inspect', '-psn_0_123', 'c:\\program files\\nova\\nova.exe', '.', path.join(root, 'nope.md'), '--flag=v'], EXE),
    { dirs: [], files: [] },
  )
})
test('openPathsFromArgv: file:// URI（Linux %u）解成裸路径再分类', () => {
  const r = openPathsFromArgv([pathToFileURL(file).href], EXE)
  assert.deepEqual(r, { dirs: [], files: [file] })
})

test('openPathsFromArgv: 入口脚本（dev/e2e `electron.exe <entry.js>` 的 argv[1]）不是用户开路径，挡掉', () => {
  const entry = path.join(root, 'desktop', 'out', 'main', 'index.js')
  const note = path.join(dir, '笔记.md')
  mkdirSync(path.dirname(entry), { recursive: true })
  writeFileSync(entry, '// entry')
  writeFileSync(note, '# x')
  // 打包版无入口元素：appEntry 缺省 '' 不过滤
  assert.deepEqual(openPathsFromArgv([entry, note], EXE), { dirs: [], files: [entry, note] })
  // 冷启动 argv.slice(1) 带 entry：传 appEntry 即挡（大小写/斜杠不敏感）
  assert.deepEqual(openPathsFromArgv([entry, note], EXE, entry), { dirs: [], files: [note] })
  assert.deepEqual(openPathsFromArgv([entry], EXE, entry.replace(/\\/g, '/').toUpperCase()), { dirs: [], files: [] })
})

test('normalizeOsPath: 斜杠/大小写/尾分隔符归一；前缀同名字目录保持可区分', () => {
  assert.equal(normalizeOsPath('D:\\Lib\\'), normalizeOsPath('d:/lib'))
  assert.notEqual(normalizeOsPath('D:\\lib'), normalizeOsPath('D:\\lib-sub'))
})

test('isPathUnder: 分隔符接界才算库内（lib-sub ≠ lib）', () => {
  assert.equal(isPathUnder('D:\\lib\\a.md', 'D:\\lib'), true)
  assert.equal(isPathUnder('D:\\lib\\sub\\b.md', 'D:/LIB'), true)
  assert.equal(isPathUnder('D:\\lib-sub\\a.md', 'D:\\lib'), false)
  assert.equal(isPathUnder('D:\\lib', 'D:\\lib'), false)
})

test('parentDirOf: 取父目录；盘根文件父级为盘符', () => {
  assert.equal(parentDirOf('D:\\lib\\a.md'), 'D:\\lib')
  assert.equal(parentDirOf('D:\\a.md'), 'D:')
})
test('isNewWindowArgv: 精确全词命中 --new-window，其余开关/路径不受影响（T-125）', () => {
  assert.equal(isNewWindowArgv(['--new-window']), true)
  assert.equal(isNewWindowArgv([EXE, '--new-window']), true)
  assert.equal(isNewWindowArgv([]), false)
  assert.equal(isNewWindowArgv([dir]), false)
  assert.equal(isNewWindowArgv(['--new-window-2', '--new_window']), false)
})
