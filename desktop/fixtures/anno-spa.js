// SPA 运行时（fixture）：外链 bundle（严格 CSP script-src 'self' 口径）。
// 水合延迟 600ms（框架异步渲染特征）；pushState 软导航 /spa-a ⇄ /spa-b 双路由。
const routes = {
  '/spa-a': '<h1>路由甲页面</h1><p id="para-a">路由甲正文：异步水合后的第一处划线目标短语，验证软导航后锚点仍可创建。</p>',
  '/spa-b': '<h1>路由乙页面</h1><p id="para-b">路由乙正文：软导航到达的第二处划线目标短语，验证按路由分键落盘。</p>',
}
function render() {
  document.getElementById('view').innerHTML = routes[location.pathname] || routes['/spa-a']
}
function go(path) {
  history.pushState({}, '', path)
  render()
}
window.addEventListener('popstate', render)
document.addEventListener('DOMContentLoaded', () => {
  setTimeout(render, 600) // 水合延迟：DOMContentLoaded 时正文尚空（真实框架特征）
  document.addEventListener('click', e => {
    const a = e.target.closest('[data-route]')
    if (a) go(a.getAttribute('data-route'))
  })
})
