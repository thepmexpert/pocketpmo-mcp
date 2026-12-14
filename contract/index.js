// @pocketpmo/mcp-contract — shared MCP contract between Agent Waffle (client)
// and PocketPMO (verification server). Zero dependencies.
export { CONTRACT_VERSION } from './version.js';
export {
  SCHEMA,
  TYPE_NAMES,
  MAX_ISSUES,
  VALIDATION_RULES,
  validate,
  isRealDate,
  analyzeDependencies,
  applyEstimateShift,
  applyRiskMitigation,
} from './validate.js';
export {
  ERROR_CATALOG,
  ERROR_CODES,
  ERROR_DATA_TYPES,
  RETRY_POLICY,
  errorInfo,
  makeContractError,
  invalidParamsError,
  retryDecision,
} from './errors.js';
export {
  TOOLS,
  TOOL_NAMES,
  VERIFICATION_TOOLS,
  COMPUTE_TOOLS,
  PROJECT_READ_TOOLS,
  PROJECT_WRITE_TOOLS,
  EVENT_TOOLS,
  TOOL_GROUPS,
  GROUP_SCOPES,
  scopeForTool,
  RESOURCE_TEMPLATES,
  PROMPTS,
  renderPrompt,
  schemaFor,
} from './tools.js';
