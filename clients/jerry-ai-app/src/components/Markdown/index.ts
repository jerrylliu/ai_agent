/**
 * Markdown 渲染组件统一导出
 *
 * 聊天（ChatBubble）与文档预览（PreviewPane）共用同一渲染器，
 * 保证"同一份 markdown 在聊天与预览里渲染结果一致"。
 */
export { default as MarkdownRenderer } from './MarkdownRenderer';
