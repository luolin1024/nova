// 探针：隔离验证 Electron main net.fetch 是否吃 --host-resolver-rules / --ignore-certificate-errors。
// 临时探针（verify/run-hubshell-1215，批次收官清）。
import { spawn } from 'node:child_process'
import { createServer } from 'node:https'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve('..', '..')
const ELECTRON = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')
const HOST = 'fixture.nova-e2e.invalid'

const dir = process.cwd()
fs.writeFileSync(path.join(dir, 'openssl.cnf'), '[req]\ndistinguished_name=dn\n[dn]\n')
execSync(`openssl req -x509 -newkey rsa:2048 -keyout k.pem -out c.pem -days 2 -nodes -subj "/CN=${HOST}"`, {
  cwd: dir, stdio: 'ignore', env: { ...process.env, OPENSSL_CONF: path.join(dir, 'openssl.cnf') },
})
const srv = createServer(
  { key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) },
  (_q, r) => { console.log('[srv] hit'); r.writeHead(200); r.end('<rss><channel><title>t</title><item><title>a</title><guid>g</guid></item></channel></rss>') },
).listen(0)
await new Promise(r => srv.on('listening', r))
const port = srv.address().port
console.log('[srv] listening', port)

fs.writeFileSync(path.join(dir, 'main.cjs'), `
const { app, net } = require('electron')
app.whenReady().then(async () => {
  try {
    const res = await net.fetch('https://${HOST}:${port}/feed.xml')
    console.log('[net] status', res.status, 'len', (await res.text()).length)
  } catch (e) { console.log('[net] ERR', String(e)) }
  app.exit(0)
})
`)

const child = spawn(ELECTRON, [
  `--host-resolver-rules=MAP ${HOST} 127.0.0.1`,
  '--ignore-certificate-errors',
  path.join(dir, 'main.cjs'),
], { cwd: dir, stdio: 'inherit' })
child.on('exit', () => { srv.close(); process.exit(0) })
setTimeout(() => { console.log('[probe] timeout'); child.kill(); srv.close(); process.exit(1) }, 30000)
