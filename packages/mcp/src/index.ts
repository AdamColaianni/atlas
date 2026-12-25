/**
 * @atlas/mcp: the agent tools. `startAgentTools` serves them as an MCP server
 * over Streamable HTTP on 127.0.0.1. The desktop app's sidecar calls it with
 * `localAtlas`, the app's own copy; the standalone `atlas-agent-tools` calls
 * it with a server and the desktop's token. Every tool call is made as an
 * agent either way.
 */
export { startAgentTools, checkDevice, StartupError, MCP_PATH, type AgentToolsOptions, type LocalAgentToolsOptions, type RunningAgentTools } from './host.js';
export { loadConfig, loadToolsConfig, readConfigFile, writeFileAtomic, configPath, checkServerUrl, tightenConfig, originOf, generateSecret, ConfigError, DEFAULT_PORT, type AgentToolsConfig, type ConfigFile, type ToolsConfig, type Env } from './config.js';
export { AtlasClient, AtlasError, type AtlasApi, type Me } from './atlas.js';
export { localAtlas, type LocalAtlasOptions } from './local.js';
export { agentNameFrom } from './session.js';
export { allTools } from './tools/index.js';
export { INSTRUCTIONS } from './instructions.js';
export { main, claudeCommand } from './cli.js';
