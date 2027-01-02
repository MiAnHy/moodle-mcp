#!/usr/bin/env node

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMoodleServer } from '../server.js';
import { createSseEngine } from '../transport/sse-engine.js';
import { MoodleRestClient } from '../moodle/client.js';
import { RoleProfile } from '../tools/types.js';
import { deleteAuthConfig, getEffectiveAuthConfig } from './auth.js';
import { runLoginCommand } from './login.js';

interface CliArgs {
  command?: string;
  transport: 'stdio' | 'sse' | 'http';
  port: number;
  host: string;
  profile: RoleProfile;
  url?: string;
  token?: string;
  service?: string;
  stateless?: boolean;
  enableCodeMode?: boolean;
  allowDefaultToken?: boolean;
  trustProxy?: boolean;
  help?: boolean;
}

export function parseCliArgs(args: string[]): CliArgs {
  const envTransport = process.env.MOODLE_TRANSPORT;
  const defaultTransport: 'stdio' | 'sse' | 'http' =
    envTransport === 'sse' || envTransport === 'http' || envTransport === 'stdio'
      ? envTransport
      : 'stdio';

  const result: CliArgs = {
    transport: defaultTransport,
    port: parseInt(process.env.PORT || '3000', 10),
    host: process.env.HOST || '127.0.0.1',
    profile: (process.env.MOODLE_PROFILE as RoleProfile) || 'all',
    stateless: process.env.MOODLE_STATELESS === 'true',
    enableCodeMode: process.env.MOODLE_ENABLE_CODE_MODE === 'true',
    allowDefaultToken: process.env.MOODLE_ALLOW_DEFAULT_TOKEN === 'true',
    trustProxy: process.env.MOODLE_TRUST_PROXY === 'true',
  };

  for (let i = 2; i < args.length; i++) {
    const rawArg = args[i];

    if (rawArg === 'login' || rawArg === 'logout') {
      result.command = rawArg;
      continue;
    }

    if (rawArg === '--help' || rawArg === '-h') {
      result.help = true;
      continue;
    }

    if (rawArg === '--stateless') {
      result.stateless = true;
      continue;
    }

    if (rawArg === '--enable-code-mode') {
      result.enableCodeMode = true;
      continue;
    }

    if (rawArg === '--allow-default-token') {
      result.allowDefaultToken = true;
      continue;
    }

    if (rawArg === '--trust-proxy') {
      result.trustProxy = true;
      continue;
    }

    let key = rawArg;
    let val: string | undefined;

    if (rawArg.includes('=')) {
      const idx = rawArg.indexOf('=');
      key = rawArg.substring(0, idx);
      val = rawArg.substring(idx + 1);
    }

    const nextValue = (): string | undefined => {
      if (val !== undefined) return val;
      const candidate = args[i + 1];
      if (candidate === undefined || candidate.startsWith('-')) {
        return undefined;
      }
      i++;
      return candidate;
    };

    if (key === '--transport' || key === '-t') {
      const actualVal = nextValue();
      if (actualVal === 'stdio' || actualVal === 'sse' || actualVal === 'http') {
        result.transport = actualVal;
      }
    } else if (key === '--port' || key === '-p') {
      const rawPort = nextValue();
      if (rawPort !== undefined) {
        const actualVal = parseInt(rawPort, 10);
        if (!isNaN(actualVal)) result.port = actualVal;
      }
    } else if (key === '--host') {
      const actualVal = nextValue();
      if (actualVal !== undefined) result.host = actualVal;
    } else if (key === '--profile') {
      const actualVal = nextValue();
      if (actualVal === 'student' || actualVal === 'teacher' || actualVal === 'admin' || actualVal === 'all') {
        result.profile = actualVal as RoleProfile;
      }
    } else if (key === '--url') {
      const actualVal = nextValue();
      if (actualVal !== undefined) result.url = actualVal;
    } else if (key === '--service') {
      const actualVal = nextValue();
      if (actualVal !== undefined) result.service = actualVal;
    } else if (key === '--token') {
      const actualVal = nextValue();
      if (actualVal !== undefined) {
        console.error(
          '[moodle-mcp] Warning: Passing --token on the CLI exposes credentials in the OS process list. Prefer MOODLE_TOKEN or `moodle-mcp login`.'
        );
        result.token = actualVal;
      }
    }
  }

  return result;
}

function printHelp(): void {
  console.log(`
Universal Moodle MCP Server (moodle-mcp)

Usage:
  npx @moodleai/mcp [command] [options]

Commands:
  login                        Interactive login to exchange Moodle credentials for a secure token
  logout                       Remove cached credentials from ~/.moodle/auth.json

Options:
  --transport, -t <stdio|http|sse>  Transport protocol (default: stdio; http/sse serves /mcp + /sse)
  --profile <role>                  Active tool profile: student | teacher | admin | all (default: all)
  --port, -p <number>               HTTP port for HTTP/SSE transport (default: 3000)
  --host <address>                  Bind host for HTTP/SSE transport (default: 127.0.0.1)
  --stateless                       Serve stateless POST /mcp without Mcp-Session-Id
  --enable-code-mode                Opt in to dynamic execution & QuickJS Code Mode on teacher profile
  --allow-default-token             Allow unauthenticated fallback to defaultToken on loopback HTTP/SSE binds only
  --trust-proxy                     Trust X-Forwarded-For (req.ip) for rate limiting behind a reverse proxy
  --url <url>                       Moodle base URL override
  --service <shortname>             Moodle web service shortname for login (default: moodle_mobile_app)
  --token <token>                   Moodle web service token override
  --help, -h                        Show this help message

Environment Variables:
  MOODLE_URL                   Moodle Base URL (e.g. https://moodle.school.edu)
  MOODLE_TOKEN                 Moodle Web Service Token
  MOODLE_SERVICE               Moodle web service shortname for login (default: moodle_mobile_app)
  MOODLE_PROFILE               Active tool profile (student, teacher, admin, all)
  MOODLE_TRANSPORT             Transport protocol (stdio, http, or sse)
  MOODLE_ALLOWED_HOSTS         Comma-separated hosts permitted via x-moodle-url in HTTP/SSE mode
  MOODLE_ENABLE_CODE_MODE      Set to 'true' to opt in to Code Mode tools on teacher profile
  MOODLE_ALLOW_DEFAULT_TOKEN   Set to 'true' to allow defaultToken fallback on loopback HTTP/SSE binds
  MOODLE_TRUST_PROXY           Set to 'true' when running behind a trusted reverse proxy
  MOODLE_READ_ONLY             Set to 'true' to hard-block all mutating tool commits
  MOODLE_EXTRA_ALLOWED_FUNCTIONS Comma-separated non-catalog Moodle functions explicitly allowed
  AUDIT_FAIL_CLOSED            Set to 'true' to fail closed on all audit write errors (always on for writes)
  PORT                         HTTP port for HTTP/SSE (default 3000)
`);
}

async function startStdioServer(cliArgs: CliArgs): Promise<void> {
  const authConfig = getEffectiveAuthConfig({ url: cliArgs.url, token: cliArgs.token });

  if (!authConfig) {
    process.stderr.write(
      '[moodle-mcp] Warning: No Moodle credentials found in env or ~/.moodle/auth.json.\n' +
      '[moodle-mcp] Run "moodle-mcp login" (or "node ./dist/cli/index.js login") or provide MOODLE_URL and MOODLE_TOKEN.\n'
    );
  }

  const client = new MoodleRestClient({
    baseUrl: authConfig?.url || 'http://localhost/moodle',
    defaultToken: authConfig?.token,
  });

  const server = createMoodleServer({
    profile: cliArgs.profile,
    enableCodeMode: cliArgs.enableCodeMode,
    client,
    token: authConfig?.token,
    userId: authConfig?.userId,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.stderr.write(
    `[moodle-mcp] Server running on stdio transport (Profile: ${cliArgs.profile})\n`
  );
}

async function startSseServer(cliArgs: CliArgs): Promise<void> {
  const defaultAuthConfig = getEffectiveAuthConfig({ url: cliArgs.url, token: cliArgs.token });

  const engine = createSseEngine({
    profile: cliArgs.profile,
    host: cliArgs.host,
    defaultUrl: defaultAuthConfig?.url,
    defaultToken: defaultAuthConfig?.token,
    allowDefaultToken: cliArgs.allowDefaultToken,
    trustProxy: cliArgs.trustProxy,
    enableCodeMode: cliArgs.enableCodeMode,
    stateless: cliArgs.stateless,
  });

  engine.app.listen(cliArgs.port, cliArgs.host, () => {
    process.stderr.write(
      `[moodle-mcp] Server running on HTTP transport at http://${cliArgs.host}:${cliArgs.port}\n` +
      `[moodle-mcp] - Streamable HTTP:     http://${cliArgs.host}:${cliArgs.port}/mcp\n` +
      `[moodle-mcp] - SSE stream endpoint: http://${cliArgs.host}:${cliArgs.port}/sse\n` +
      `[moodle-mcp] - Messages endpoint:   http://${cliArgs.host}:${cliArgs.port}/messages\n` +
      `[moodle-mcp] - Active Profile:      ${cliArgs.profile}\n`
    );
  });
}

export async function main(): Promise<void> {
  const cliArgs = parseCliArgs(process.argv);

  if (cliArgs.help) {
    printHelp();
    return;
  }

  if (cliArgs.command === 'login') {
    await runLoginCommand(undefined, { service: cliArgs.service });
    return;
  }

  if (cliArgs.command === 'logout') {
    const removed = deleteAuthConfig();
    console.log(removed ? 'Removed cached credentials (~/.moodle/auth.json).' : 'No cached credentials found.');
    return;
  }

  if (cliArgs.transport === 'sse' || cliArgs.transport === 'http') {
    await startSseServer(cliArgs);
  } else {
    await startStdioServer(cliArgs);
  }
}

// Execute main only when invoked directly as CLI entrypoint (resolve symlinks for npx/global bin)
const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isMainModule) {
  main().catch((err) => {
    console.error('[moodle-mcp] Fatal error:', err);
    process.exit(1);
  });
}
