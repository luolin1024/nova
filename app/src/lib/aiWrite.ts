// 划线 AI（总结 / 润色 / 扩写 / 自定义指令）的提示词模板，App.tsx 调用。
// 产出口径按 docs/marketing/humanizer-zh.md 压缩：直说不套话、不增事实不改确定性；
// 并禁止模型编造 [[双链]]——只允许参考资料里真实出现的标题。纯字符串拼接，不依赖模型。

export type AiWriteKind = 'summarize' | 'rewrite' | 'expand' | 'custom'

/** 所有划线动作共用的人性化约束；custom 时用户指令优先 */
export const AI_WRITE_RULES =
  '通用要求：直接给结果，不加铺垫和开场白，不用「值得注意的是」「总而言之」「让我们」「希望这有帮助」这类套话，不堆 emoji，不滥用破折号；' +
  '只基于给到的内容，不增加没有的事实、数字与来源，不把「可能」改成确定；' +
  '不要输出 [[双链]] 语法：笔记标题可以直接提到名字，但不要用 [[]] 包起来。'

const TASKS: Record<Exclude<AiWriteKind, 'custom'>, string> = {
  summarize: '总结下面的内容：只列关键要点，直说，不写套话式的开头与升华式的结尾。',
  rewrite:
    '润色下面的内容：表达更清楚流畅，保留作者原本的语气与用词，事实、数字和「可能」「大约」这类限定词都不改，长度大致不变。',
  expand: '扩写下面的内容：只基于原意展开解释与细节，不注水，不引入编造的信息。',
}

/** 组装划线 AI 的完整提示词：任务行 + 原文 + 通用约束 */
export function aiWritePrompt(kind: AiWriteKind, text: string, instruction?: string): string {
  const task =
    kind === 'custom'
      ? `${instruction ?? ''}（对下面的内容生效，不改变事实与含义；与下面的通用要求冲突时，以这条指令为准）`
      : TASKS[kind]
  return `${task}\n\n${text}\n\n${AI_WRITE_RULES}`
}
