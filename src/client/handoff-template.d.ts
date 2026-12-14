// 宿主半区 `lib/handoff-template.mjs` 的最小类型声明（**只声明客户端真正用到的导出**）。
//
// 与 `handoff-config.d.ts` 同理：用 wildcard ambient module 声明匹配模块说明符尾部。
// 这样设置页「交接模板」能展示与宿主**同一份**内置兜底模板（各抄一份迟早漂移）。
//
// ⚠️ 声明必须与 `lib/handoff-template.mjs` 的运行期实现一致；本文件不参与打包。

declare module '*/handoff-template.mjs' {
  /** 内置交接模板（用户留空时生成交接文档用的兜底提示词）。 */
  export const HANDOFF_TEMPLATE_DEFAULT: string
}
