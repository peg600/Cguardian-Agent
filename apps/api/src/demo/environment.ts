// Some libraries install global callbacks while modules load. Set these flags
// in the dedicated demo process before importing the graph or its adapters.
export function isolateDemo(env: NodeJS.ProcessEnv) {
  for (const flag of [
    'LANGCHAIN_DEBUG',
    'LANGCHAIN_VERBOSE',
    'LANGCHAIN_TRACING',
    'LANGCHAIN_TRACING_V2',
    'LANGSMITH_TRACING',
    'LANGSMITH_TRACING_V2',
    'LANGFUSE_ENABLED',
  ])
    env[flag] = 'false';
  delete env.LANGSMITH_API_KEY;
  delete env.LANGCHAIN_API_KEY;
  delete env.OPENAI_LOG;
  // This profile reads a local knowledge snapshot even with the optional planner.
  env.KNOWLEDGE_RELEASES = 'file';
}
