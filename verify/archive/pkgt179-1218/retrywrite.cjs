// retrywrite: 天擎 EDR 对打包产物（Nova.exe 资源段改写等）瞬时 UNKNOWN/EBUSY/EPERM，重试穿透。
// 触发实录 2026-12-18: resEdit editWindowsResources → fs.promises.writeFile UNKNOWN (T-168 同型)。
const fs = require('fs');
const RETRYABLE = new Set(['UNKNOWN', 'EBUSY', 'EPERM', 'EACCES']);
const wrap = (orig) => async (...args) => {
  for (let i = 0; ; i++) {
    try { return await orig(...args); }
    catch (e) {
      if (i >= 11 || !RETRYABLE.has(e.code)) throw e;
      await new Promise(r => setTimeout(r, 200 * (i + 1)));
    }
  }
};
for (const m of ['writeFile', 'open', 'rename', 'unlink', 'copyFile']) {
  fs.promises[m] = wrap(fs.promises[m].bind(fs.promises));
}
