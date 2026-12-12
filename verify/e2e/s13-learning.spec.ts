// 场景十三（Learning Center MVP，PRD docs/prd/2026-12-07-LearningCenter-PRD.md 验收 E2E s13）：
// 真 PDF（含书签）导入 → 目录识别 → 计划确认（未确认零落库的黑盒断言）→ 章节讲解（假端点，
// 断言苏格拉底提示词真的进了本轮 system）→ 记下来沉淀（确认门）→ 测验 → 掌握度落库 → 项目关联。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, attachOnFailure, startMockAI, typeInDock } from './helpers'

const PORT = 9414
const AI_PORT = 18614
const BOOK = 'sample-book.pdf'

const invoke = (page: import('@playwright/test').Page, expr: string) => page.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${expr}))`)

/** 手搓一份合法 PDF（三页 + 两章书签 + ASCII 文本流；偏移程序化计算，pdf.js 直读） */
function buildPdfWithOutline(): Buffer {
  const text = (lines: [number, string][]) =>
    lines.map(([size, s]) => `BT /F1 ${size} Tf 72 ${760 - size * 2} Td (${s.replace(/([()\\\\])/g, '\\\\$1')}) Tj ET`).join('\n')
  const stream = (body: string) => {
    const bytes = Buffer.byteLength(body, 'latin1')
    return `<< /Length ${bytes} >>\nstream\n${body}\nendstream`
  }
  const objs: string[] = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 5 0 R 6 0 R] /Count 3 >>',
    '<< /Type /Outlines /First 7 0 R /Last 8 0 R /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 9 0 R >> >> /Contents 10 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 9 0 R >> >> /Contents 11 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 9 0 R >> >> /Contents 12 0 R >>',
    '<< /Title (Chapter 1 Incremental Indexing) /Parent 3 0 R /Next 8 0 R /Dest [4 0 R /Fit] >>',
    '<< /Title (Chapter 2 Vector Retrieval) /Parent 3 0 R /Dest [6 0 R /Fit] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(
      text([
        [16, 'Chapter 1 Incremental Indexing'],
        [12, 'Incremental indexing only recomputes the changed files.'],
        [12, 'Unchanged notes keep their tokens and vectors.'],
        [12, 'A pending table drives what gets sliced next.'],
      ]),
    ),
    stream(
      text([
        [12, 'Chapter one continues on this page with more body text.'],
        [12, 'The cache keeps per-page text for chapter contexts.'],
      ]),
    ),
    stream(
      text([
        [16, 'Chapter 2 Vector Retrieval'],
        [12, 'Hybrid search mixes vectors with full text matching.'],
        [12, 'Chapter mastery is graded by quiz answers.'],
      ]),
    ),
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefAt = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

test('learning 全链路：导入→目录→计划确认→讲解→沉淀→测验→掌握度→项目关联', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { home, userdata, dir } = stage('s13')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/docs`, { recursive: true })
  fs.writeFileSync(`${VAULT}/docs/${BOOK}`, buildPdfWithOutline())
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT, { chatAnswer: '我先问你一个问题：这一章的开头例子说明了什么？说说你的理解。' })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page

  try {
    // 本库只有 PDF（无 md 可开）：等应用壳就绪（顶栏「学习」贡献图标）而非编辑器
    const opened = await until(page, `!!document.querySelector('[aria-label="工作模式"] button[aria-label="学习"]')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // ---- 打开学习视图（贡献图标直达）+ 候选列表 ----
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="学习"]').click()`)
    const view = await until(page, `!!document.querySelector('[aria-label="学习视图"]')`, 15000, 300)
    expect(view, '学习视图打开').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导入资料')?.click()`)
    const cand = await until(page, `document.querySelectorAll('[aria-label="导入候选"] li').length === 1 ? 'ok' : null`, 15000, 300)
    expect(cand, '候选列出示例书').toBe('ok')

    // ---- 导入（前端 pdf.js 提取文本与书签）→ 目录识别为两章 ----
    await page.evaluate(`[...document.querySelectorAll('[aria-label="导入候选"] button')].find(b => (b.textContent ?? '').trim() === '导入')?.click()`)
    const material = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('learning_list', { root: ${JSON.stringify(VAULT)} }).then(ms => ms.find(m => m.toc.length === 2) ?? null)`,
      60000,
      500,
    )
    expect(material, 'PDF 导入并识别出两章').toBeTruthy()
    expect(material.toc[0].title, '第一章来自书签').toBe('Chapter 1 Incremental Indexing')
    expect([material.toc[0].from_page, material.toc[0].to_page], '章一区间 = 页 1–2').toEqual([1, 2])
    expect([material.toc[1].from_page, material.toc[1].to_page], '章二区间 = 页 3').toEqual([3, 3])
    expect(material.doc_path.startsWith('attachments/learning/'), '导入 = 复制进 attachments/learning').toBe(true)
    expect(fs.existsSync(`${VAULT}/${material.doc_path}`), '副本真实落盘').toBe(true)

    // ---- 学习目标 + 生成计划：waiting_approval 前零落库（PRD 验收 3 黑盒断言） ----
    await page.evaluate(`[...document.querySelectorAll('[aria-label="资料列表"] button')].find(b => b.textContent.includes(${JSON.stringify(BOOK)}))?.click()`)
    const goalShown = await until(page, `!!document.querySelector('[aria-label="学习目标"]')`, 15000, 300)
    expect(goalShown, '资料面板展开').toBeTruthy()
    await page.evaluate(`(() => {
      const el = document.querySelector('[aria-label="学习目标"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, '理解增量索引的原理')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存目标')?.click()`)
    const goalSaved = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('learning_list', { root: ${JSON.stringify(VAULT)} }).then(ms => ms[0]?.goal === '理解增量索引的原理' ? 'ok' : null)`,
      15000,
      300,
    )
    expect(goalSaved, '学习目标已保存').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '生成学习计划')?.click()`)
    const draft = await until(page, `!!document.querySelector('[aria-label="计划草稿"]')`, 90000, 500)
    expect(draft, '计划生成 → 待确认').toBeTruthy()
    const planRun = (await invoke(page, `['run_list', { root: ${JSON.stringify(VAULT)} }]`)).find(
      (r: { context_refs: { kind: string }[] }) => r.context_refs.some(c => c.kind === 'material'),
    )
    expect(planRun, '计划 Run 存在（runtime=pi）').toBeTruthy()
    const projectsBefore = (await invoke(page, `['project_list', { root: ${JSON.stringify(VAULT)} }]`)) as unknown[]
    expect(projectsBefore.length, '未确认零落库：还没有项目').toBe(0)

    // ---- 确认计划：项目 + 里程碑任务 + 资料关联 + run completed ----
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '确认计划')?.click()`)
    const approved = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('project_list', { root: ${JSON.stringify(VAULT)} }).then(ps => ps.find(p => p.name === '学习：sample-book')?.id ?? null)`,
      60000,
      500,
    )
    expect(approved, '自动建「学习：sample-book」项目').toBeTruthy()
    const tasks = (await invoke(
      page,
      `['task_list', { root: ${JSON.stringify(VAULT)}, filter: { project_id: ${JSON.stringify(approved)} } }]`,
    )) as { title: string }[]
    expect(tasks.length, '每里程碑一 task').toBe(2)
    expect(tasks.every(t => t.title.startsWith('里程碑')), '任务标题来自计划里程碑').toBe(true)
    const docsLinked = (await invoke(page, `['project_list_docs', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(approved)} }]`)) as string[]
    expect(docsLinked, '资料挂 project_docs').toContain(material.doc_path)
    const runAfter = (await invoke(page, `['run_get', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(planRun.id)} }]`))
    expect(runAfter.state, '计划 Run 完成').toBe('completed')
    expect(runAfter.project_id, '运行归属学习项目').toBe(approved)
    const planCall = log.find(c => c.kind === 'learning_plan')
    expect(planCall, '计划走了一次模型调用').toBeTruthy()

    // ---- 章节讲解（假端点）：学习上下文进坞、苏格拉底提示词进本轮 system、会话带「学习：」标识 ----
    await page.evaluate(`[...document.querySelectorAll('[aria-label="章节列表"] button')].find(b => b.textContent.includes('Chapter 1'))?.click()`)
    const chapter = await until(page, `!!document.querySelector('[aria-label="当前章节"]')`, 15000, 300)
    expect(chapter, '当前章节面板出现').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '讲解本章')?.click()`)
    const dockOpen = await until(page, `!!document.querySelector('[aria-label="学习讲解模式"]')`, 15000, 300)
    expect(dockOpen, 'AI 坞进入学习讲解模式').toBeTruthy()
    await typeInDock(page, '这一章讲了什么？')
    await page.evaluate(`[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
    const convo = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} }).then(cs => cs.find(c => c.title.startsWith('学习：'))?.title ?? null)`,
      90000,
      500,
    )
    expect(convo, '会话带学习上下文标识（学习：…）').toBeTruthy()
    const socraticTurn = log.find(c => c.kind === 'chat' && c.system.includes('先问后讲') && c.user.includes('【引用文档：Chapter 1'))
    expect(socraticTurn, '苏格拉底提示词 + 章节文本真的进了本轮（system 三要素 + 引用章节）').toBeTruthy()

    // ---- 沉淀（确认门）：确认后 md 落盘 + project_docs 关联 ----
    const noteBtn = await until(page, `!!document.querySelector('[aria-label="记下来"]')`, 30000, 400)
    expect(noteBtn, '回答出现「记下来」').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="记下来"]')?.click()`)
    const dialog = await until(page, `!!document.querySelector('[aria-label="记下来确认"]')`, 15000, 300)
    expect(dialog, '确认门弹窗出现').toBeTruthy()
    const docsBefore = (await invoke(page, `['project_list_docs', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(approved)} }]`)).length
    await page.evaluate(`[...document.querySelectorAll('[aria-label="记下来确认"] button')].find(b => (b.textContent ?? '').trim() === '确认保存')?.click()`)
    const noteSaved = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('project_list_docs', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(approved)} }).then(ds => ds.length > ${docsBefore} ? 'ok' : null)`,
      30000,
      400,
    )
    expect(noteSaved, '笔记自动关联学习项目').toBe('ok')
    const noteFile = fs.readdirSync(`${VAULT}/pages`).find(f => f.startsWith('学习笔记：'))
    expect(noteFile, '知识库 md 落盘（确认门后的正文）').toBeTruthy()

    // ---- 章节测验（T-59 选择题）：出题（假端点）→ 确认门入库 → 作答 → 本地判分 → 掌握度落库 ----
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '检验掌握')?.click()`)
    const gate = await until(page, `!!document.querySelector('[aria-label="选择题确认门"]')`, 60000, 500)
    expect(gate, 'AI 选择题草稿进确认门（AI 写盘经确认，产品硬规则 3）').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('[aria-label="选择题确认门"] button')].find(b => (b.textContent ?? '').trim() === '确认入库')?.click()`)
    const quizOpen = await until(page, `!!document.querySelector('[aria-label="章节测验"]')`, 30000, 400)
    expect(quizOpen, '确认入库后测验上屏').toBeTruthy()
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="章节测验"] input[type="radio"]').length`), '3 题 × 4 选项').toBe(12)
    // mock 答案下标 0/1/2：逐题点正确选项（第 0 章 = quiz-0-<题号>）
    for (const [i, pick] of [0, 1, 2].entries()) {
      await page.evaluate(`document.querySelectorAll('input[name="quiz-0-${i}"]')[${pick}].click()`)
    }
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '提交答卷')?.click()`)
    const mastery = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('learning_mastery', { root: ${JSON.stringify(VAULT)}, materialId: ${JSON.stringify(material.id)} }).then(ms => ms[0]?.state === 'good' ? 'ok' : null)`,
      90000,
      500,
    )
    expect(mastery, '掌握度判分落库为 good').toBe('ok')
    const masteryRow = (await invoke(page, `['learning_mastery', { root: ${JSON.stringify(VAULT)}, materialId: ${JSON.stringify(material.id)} }]`))[0]
    expect(masteryRow.quiz.length, 'quiz_json 追加历次作答').toBe(1)
    expect(masteryRow.quiz[0].verdict.length, '逐题判分都在').toBe(3)
    expect(masteryRow.quiz[0].answers, '所选下标进历次记录').toEqual([0, 1, 2])
    const chipShown = await until(page, `document.querySelector('[aria-label="当前章节"]').textContent.includes('掌握良好') ? 'ok' : null`, 15000, 300)
    expect(chipShown, '掌握度上屏（当前章节）').toBe('ok')
    expect(log.some(c => c.kind === 'learning_quiz'), '出题走一次模型调用').toBe(true)
    expect(log.some(c => c.user.includes('逐题评定掌握程度')), '判分本地确定，不再调模型').toBe(false)
    await sleep(200)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
