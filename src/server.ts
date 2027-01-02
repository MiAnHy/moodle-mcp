import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { MoodleClient } from './types/moodle.js';
import {
  RoleProfile,
  ToolRegistry,
  codeModeToolRegistry,
  defaultToolRegistry,
} from './tools/index.js';

const SERVER_VERSION = (() => {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : '1.0.2';
  } catch {
    return '1.0.2';
  }
})();
import {
  staticResources,
  resourceTemplates,
  readResource,
} from './resources/index.js';
import { listBundledSkills, readBundledSkill } from './resources/skills.js';

const ListSkillsRequestSchema = z.object({
  method: z.literal('skills/list'),
  params: z.object({}).passthrough().optional(),
});

const GetSkillRequestSchema = z.object({
  method: z.literal('skills/get'),
  params: z.object({
    name: z.string(),
  }),
});

export interface MoodleServerOptions {
  profile?: RoleProfile;
  registry?: ToolRegistry;
  enableCodeMode?: boolean;
  client?: MoodleClient;
  token?: string;
  userId?: number;
  getClient?: () => MoodleClient;
  getToken?: () => string | undefined;
}

/**
 * Factory function creating a fully configured Moodle MCP Server instance.
 */
export function createMoodleServer(options: MoodleServerOptions = {}): Server {
  const profile = options.profile || 'all';
  const enableCodeMode = options.enableCodeMode ?? process.env.MOODLE_ENABLE_CODE_MODE === 'true';
  const registry =
    options.registry || (enableCodeMode && profile === 'teacher' ? codeModeToolRegistry : defaultToolRegistry);

  const clientResolver = (): MoodleClient => {
    if (options.getClient) return options.getClient();
    if (options.client) return options.client;
    throw new Error('MoodleClient not configured for this server instance.');
  };

  const tokenResolver = (): string | undefined => {
    if (options.getToken) return options.getToken();
    return options.token;
  };

  let cachedUserId: number | undefined = options.userId;

  const userIdResolver = async (client: MoodleClient, token?: string): Promise<number | undefined> => {
    if (cachedUserId !== undefined) return cachedUserId;
    try {
      const info = await client.callFunction('core_webservice_get_site_info', {}, token);
      if (info && typeof info.userid === 'number') {
        cachedUserId = info.userid;
      }
    } catch {
      // Non-fatal fallback when site info is unavailable
    }
    return cachedUserId;
  };

  const server = new Server(
    {
      name: 'moodle-mcp',
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
        experimental: {
          'io.modelcontextprotocol/skills': {},
        },
      },
    }
  );

  // 1. Tool Listing (precomputed from deep ToolRegistry)
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: registry.getMcpToolsForProfile(profile),
    };
  });

  const LOCAL_ONLY_TOOLS = new Set(['moodle_search_functions', 'moodle_describe_function']);

  // 2. Tool Execution (delegated to deep ToolRegistry)
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<any> => {
    const { name, arguments: args } = request.params;
    const client = clientResolver();
    const token = tokenResolver();
    const userId = LOCAL_ONLY_TOOLS.has(name) ? cachedUserId : await userIdResolver(client, token);

    return registry.dispatchTool(
      name,
      args,
      {
        client,
        token,
        userId,
      },
      profile
    );
  });

  // 3. Resource Listing
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: staticResources.map((res) => ({
        uri: res.uri,
        name: res.name,
        mimeType: res.mimeType,
        description: res.description,
      })),
    };
  });

  // 4. Resource Templates
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    return {
      resourceTemplates: resourceTemplates.map((template) => ({
        uriTemplate: template.uriTemplate,
        name: template.name,
        mimeType: template.mimeType,
        description: template.description,
      })),
    };
  });

  // 5. Read Resource
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    try {
      const client = clientResolver();
      const token = tokenResolver();
      const resource = await readResource(uri, client, token, profile);

      return {
        contents: [
          {
            uri: resource.uri,
            mimeType: resource.mimeType,
            text: resource.text,
          },
        ],
      };
    } catch (error: any) {
      throw new Error(`Failed to read resource '${uri}': ${error.message}`);
    }
  });

  // 6. Prompts Listing (profile-scoped bundled skills)
  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    const skills = listBundledSkills(profile);
    return {
      prompts: skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        arguments: [
          {
            name: 'context',
            description: 'Optional course ID, assignment ID, or task objective to apply this workflow to.',
            required: false,
          },
        ],
      })),
    };
  });

  // 7. Get Prompt (returns role-scoped Moodle skill playbook)
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: promptArgs } = request.params;
    const skill = readBundledSkill(name, profile);
    if (!skill) {
      throw new Error(`Prompt '${name}' not found or not active for profile '${profile}'.`);
    }

    const extraContext =
      promptArgs && typeof promptArgs.context === 'string' && promptArgs.context.trim().length > 0
        ? `\n\n---\n\n## Active Task Context\n${promptArgs.context.trim()}`
        : '';

    return {
      description: skill.description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `${skill.markdown}${extraContext}`,
          },
        },
      ],
    };
  });

  // 8. Skills Extension: skills/list (io.modelcontextprotocol/skills)
  server.setRequestHandler(ListSkillsRequestSchema as any, async () => {
    const skills = listBundledSkills(profile);
    return {
      skills: skills.map((s) => ({
        name: s.name,
        description: s.description,
        version: s.version,
        uri: s.uri,
        sha256: s.sha256,
      })),
    };
  });

  // 9. Skills Extension: skills/get (io.modelcontextprotocol/skills)
  server.setRequestHandler(GetSkillRequestSchema as any, async (request: any) => {
    const name = request.params?.name;
    const skill = typeof name === 'string' ? readBundledSkill(name, profile) : null;
    if (!skill) {
      throw new Error(`Skill '${String(name)}' not found or not active for profile '${profile}'.`);
    }
    return {
      skill: {
        name: skill.name,
        description: skill.description,
        version: skill.version,
        uri: skill.uri,
        sha256: skill.sha256,
        content: skill.markdown,
      },
    };
  });

  return server;
}
