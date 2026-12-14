// 投影读取兼容层：DSH 0.3 删掉了 `sessionProjections.stateOf(session, key)`。
//
// 0.3 的公开读法是 `getProjections(session, keys)`，返回 `{ values, meta, asOfSeq }`；
// 0.2 各版本只有 `stateOf(session, key)`，个别构建另有 `snapshot(session, keys)`。
// 本模块按能力探测三种形态，**不吞异常**：调用方的 try/catch 还要靠异常记录"投影这条路挂了"。
//
// ⚠️ 不要在这里 import 任何 `@deepseek-ai/*`：插件顶层零内核依赖是硬纪律。

/**
 * 读取一个投影单元的当前值。
 * @param {object|undefined} registry - `ctx.get('sessionProjections')`。
 * @param {object|undefined} session - 目标会话。
 * @param {string} key - 投影键（如 `turnOutline` / `contextPressure` / `subagent`）。
 * @returns {unknown|undefined} 值；服务缺失或键没注册时为 undefined，读取抛错时向上抛。
 */
export function readProjection(registry, session, key) {
  if (registry === undefined || registry === null) return undefined
  if (session === undefined || session === null) return undefined
  if (typeof registry.getProjections === 'function') {
    return viewOf(registry.getProjections(session, [key]), key)
  }
  if (typeof registry.stateOf === 'function') {
    return registry.stateOf(session, key)
  }
  if (typeof registry.snapshot === 'function') {
    return viewOf(registry.snapshot(session, [key]), key)
  }
  return undefined
}

/**
 * 该注册表能否读投影（用来区分"服务缺失"和"值缺失"）。
 * @param {object|undefined} registry - `ctx.get('sessionProjections')`。
 * @returns {boolean} 有任一读法就为 true。
 */
export function canReadProjections(registry) {
  if (registry === undefined || registry === null) return false
  return typeof registry.getProjections === 'function'
    || typeof registry.stateOf === 'function'
    || typeof registry.snapshot === 'function'
}

/**
 * 从快照里取一个视图值。
 * @param {object|undefined} snapshot - `{ values, meta }` 形状。
 * @param {string} key - 投影键。
 * @returns {unknown|undefined} 值；该单元报错或未注册时为 undefined。
 */
function viewOf(snapshot, key) {
  if (snapshot === undefined || snapshot === null) return undefined
  if (snapshot.meta?.[key]?.error === true) return undefined
  return snapshot.values?.[key]
}
