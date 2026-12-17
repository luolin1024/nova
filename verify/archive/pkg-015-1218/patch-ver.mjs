import fs from 'node:fs'
const files = ['verify/run-pkg-015-1218/smoke-pkg.mjs', 'verify/run-pkg-015-1218/smoke-qa.mjs']
const marker = "const row = [...document.querySelectorAll('[aria-labelledby]')].find(el => { const l = document.getElementById(el.getAttribute('aria-labelledby')); return l && l.textContent.trim() === '版本' })"
const repl = "const lbl = [...document.querySelectorAll('p[id]')].find(p => p.textContent.trim() === '版本')\n      const row = lbl && lbl.parentElement && lbl.parentElement.parentElement ? lbl.parentElement.parentElement : null"
for (const f of files) {
  let s = fs.readFileSync(f, 'utf8')
  if (!s.includes(marker)) throw new Error('detect-marker missing in ' + f)
  s = s.replace(marker, repl)
  const badRe = '/v0\\\\.1\\\\.5/'
  if (!s.includes(badRe)) throw new Error('assert-regex missing in ' + f)
  s = s.split(badRe).join('/v0\\.1\\.5/')
  fs.writeFileSync(f, s)
  console.log('patched', f)
}
