// ---------------------------------------------------------------------------
// Tool Search — unified public API
// ---------------------------------------------------------------------------

export { tokenize, buildCatalog, searchCatalog, type CatalogEntry } from './bm25.js';
export { CORE_TOOL_NAMES, BRIDGE_TOOL_NAMES, isDeferrable, classifyTools } from './classifier.js';
export { estimateTokens, shouldActivate, shouldPreselect } from './threshold.js';
export { loadConfig, type ToolSearchConfig } from './config.js';
export {
  createBridgeTools,
  TOOL_SEARCH_NAME,
  TOOL_DESCRIBE_NAME,
  TOOL_CALL_NAME,
  type BridgeToolDeps,
} from './bridge-tools.js';
export { assembleTools, type AssemblyResult } from './assemble.js';
export {
  TOOL_PRESELECT_POINT_ID,
  MAX_PRESELECTED_TOOLS,
  PRESELECT_RECALL_LIMIT,
  UNRELATED_DROP_PROBABILITY,
  PRESELECT_SUGGESTION_PREFIX,
  preselectCatalog,
  preselectCandidates,
  preselectCandidateKeys,
  createToolPreselectSpec,
  toolPreselectSpec,
  preselectTools,
  formatPreselectSuggestion,
  type PreselectTool,
  type PreselectCandidate,
  type PreselectState,
  type PreselectToolsInput,
  type PreselectResult,
} from './preselect.js';
