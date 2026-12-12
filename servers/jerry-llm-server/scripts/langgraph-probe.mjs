// langgraph ESM 运行时兼容性探针（在 jerry-llm-server 目录下运行以命中 node_modules）
try {
  const lg = await import('@langchain/langgraph');
  console.log('ESM import OK:', typeof lg.StateGraph, typeof lg.Annotation, typeof lg.START);
  const { StateGraph, Annotation, START, END } = lg;
  // 最小图冒烟：单节点直通（Annotation 泛型是 TS 语法，运行时直接调用 Annotation()）
  const S = Annotation.Root({ v: Annotation() });
  const graph = new StateGraph(S)
    .addNode('n', (s) => ({ v: `${s.v}!` }))
    .addEdge(START, 'n')
    .addEdge('n', END)
    .compile();
  const out = await graph.invoke({ v: 'hello' });
  console.log('graph invoke OK:', JSON.stringify(out));
} catch (e) {
  console.error('FAILED:', e.message);
  process.exit(1);
}
