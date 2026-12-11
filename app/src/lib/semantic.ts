/**
 * 语义搜索的输入门槛与单飞调度（S18 / `18` §7）：
 * - 最短 2 个字符：更短的输入语义检索基本无意义，也省一次向量请求；
 * - 单飞：同一时刻至多一个在途请求；更新的查询作废在途与排队中的旧查询
 *   （被作废的调用不再发网络、返回 null），快速连打不堆积请求。
 */

/** 语义检索的最短输入长度（字符数，trim 后） */
export const SEMANTIC_MIN_CHARS = 2

export function semanticReady(text: string): boolean {
  return text.trim().length >= SEMANTIC_MIN_CHARS
}

export interface SemanticGate {
  /** 排队执行一次检索；被更新的查询作废时返回 null（不发网络也不交结果） */
  run<T>(query: string, fetch: (q: string) => Promise<T[]>): Promise<T[] | null>
  /** 立即作废在途与排队中的调用（关闭面板 / 换库时用） */
  cancel(): void
}

export function createSemanticGate(): SemanticGate {
  let gen = 0
  let chain: Promise<unknown> = Promise.resolve()
  return {
    run(query, fetch) {
      const mine = ++gen
      const turn = chain.then(() => (mine === gen ? fetch(query) : null))
      chain = turn.then(
        () => undefined,
        () => undefined,
      )
      return turn.then(r => (mine === gen ? r : null), () => null)
    },
    cancel() {
      gen++
    },
  }
}
