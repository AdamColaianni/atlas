import { ConfigError, loadConfig, type Env } from './config.js';
import { StartupError, startAgentTools, type RunningAgentTools } from './host.js';

/** The standalone program: reads the config, starts the agent tools, says how to connect. Everything goes to stderr. */

const HELP = `atlas-agent-tools: the Atlas agent tools, an MCP server on 127.0.0.1.

Usage: atlas-agent-tools [--hide-secret]

  --hide-secret   Do not print the local secret in the registration command.

Configuration: $ATLAS_CONFIG, else $XDG_CONFIG_HOME/atlas/config.json, else ~/.config/atlas/config.json
  { "serverUrl", "token", "agentTools": { "port", "secret" } }
Variables override it: ATLAS_URL, ATLAS_TOKEN,
ATLAS_TOOLS_PORT, ATLAS_TOOLS_SECRET, ATLAS_ALLOW_INSECURE=1 (allow plain http:// to another machine).`;

/** The exact command that registers the tools with Claude Code, for every project on this machine. */
export function claudeCommand(url: string, secret: string | null): string {
  const value = secret ?? '<agentTools.secret from the config file>';
  return `claude mcp add --transport http --scope user atlas ${url} --header "Authorization: Bearer ${value}"`;
}

export interface MainResult {
  readonly code: number;
  readonly running?: RunningAgentTools;
}

export async function main(argv: readonly string[], env: Env, say: (line: string) => void): Promise<MainResult> {
  if (argv.includes('--help') || argv.includes('-h')) {
    say(HELP);
    return { code: 0 };
  }
  const unknown = argv.filter((arg) => arg !== '--hide-secret');
  if (unknown.length > 0) {
    say(`atlas-agent-tools: unknown argument ${unknown[0]}. See --help.`);
    return { code: 2 };
  }
  try {
    const config = loadConfig(env);
    for (const notice of config.notices) say(`atlas-agent-tools: ${notice}`);
    const running = await startAgentTools({ serverUrl: config.serverUrl, token: config.token, secret: config.secret, port: config.port });
    say(`atlas-agent-tools: listening on ${running.url}, using the desktop device "${running.device.name}" at ${config.serverUrl}.`);
    say('Register it with Claude Code (once):');
    say(`  ${claudeCommand(running.url, argv.includes('--hide-secret') ? null : config.secret)}`);
    say('Any MCP client: Streamable HTTP at that URL, with the header Authorization: Bearer <agentTools.secret>.');
    return { code: 0, running };
  } catch (error) {
    if (error instanceof ConfigError || error instanceof StartupError) {
      say(`atlas-agent-tools: ${error.message}`);
      return { code: 1 };
    }
    throw error;
  }
}
