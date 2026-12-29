import { MoodleClient } from '../types/moodle.js';
import { RoleProfile } from '../tools/types.js';
import { semanticPruner } from '../transformers/index.js';
import { readBundledSkill } from './skills.js';

export interface ResourceTemplate {
  uriTemplate: string;
  name: string;
  mimeType: string;
  description: string;
}

export interface ResourceDefinition {
  uri: string;
  name: string;
  mimeType: string;
  description: string;
}

export const staticResources: ResourceDefinition[] = [
  {
    uri: 'moodle://site/info',
    name: 'Site Information',
    mimeType: 'application/json',
    description: 'Current Moodle site version, release, sitename, and authenticated user overview.',
  },
];

export const resourceTemplates: ResourceTemplate[] = [
  {
    uriTemplate: 'moodle://courses/{courseId}/syllabus',
    name: 'Course Syllabus',
    mimeType: 'text/markdown',
    description: 'Structured course syllabus, weekly outline, modules, and activity descriptions in Markdown.',
  },
  {
    uriTemplate: 'moodle://courses/{courseId}/contents',
    name: 'Course Contents Tree',
    mimeType: 'application/json',
    description: 'Complete hierarchical sections, modules, assignments, and resources for a course.',
  },
  {
    uriTemplate: 'moodle://skills/{name}',
    name: 'Bundled Moodle Agent Skill',
    mimeType: 'text/markdown',
    description: 'Role-scoped operational playbook and safety rules for Moodle MCP workflows.',
  },
  {
    uriTemplate: 'skill://{name}/SKILL.md',
    name: 'MCP Skill Playbook (skill://)',
    mimeType: 'text/markdown',
    description: 'Canonical skill:// URI for role-scoped Moodle MCP playbooks with SHA-256 digest support.',
  },
];

interface ResourceHandlerResult {
  mimeType: string;
  text: string;
}

interface ResourceRoute {
  match: (uri: string) => Record<string, any> | null;
  handler: (
    params: Record<string, any>,
    client: MoodleClient,
    token?: string,
    profile?: RoleProfile
  ) => Promise<ResourceHandlerResult>;
}

function staticRoute(
  uri: string,
  handler: (
    params: Record<string, any>,
    client: MoodleClient,
    token?: string,
    profile?: RoleProfile
  ) => Promise<ResourceHandlerResult>
): ResourceRoute {
  return {
    match: (targetUri: string) => (targetUri === uri ? {} : null),
    handler,
  };
}

function templateRoute(
  regex: RegExp,
  extractParams: (match: RegExpMatchArray) => Record<string, any>,
  handler: (
    params: Record<string, any>,
    client: MoodleClient,
    token?: string,
    profile?: RoleProfile
  ) => Promise<ResourceHandlerResult>
): ResourceRoute {
  return {
    match: (targetUri: string) => {
      const match = targetUri.match(regex);
      return match ? extractParams(match) : null;
    },
    handler,
  };
}

/**
 * Declarative Resource Routes table.
 */
export const resourceRoutes: ResourceRoute[] = [
  // 1. Static Route: moodle://site/info
  staticRoute('moodle://site/info', async (_params, client, token) => {
    const rawSiteInfo = await client.callFunction('core_webservice_get_site_info', {}, token);
    const sanitized = semanticPruner.stripSensitiveFields(rawSiteInfo);
    const prunedInfo = {
      sitename: sanitized.sitename,
      username: sanitized.username,
      firstname: sanitized.firstname,
      lastname: sanitized.lastname,
      fullname: sanitized.fullname,
      userid: sanitized.userid,
      siteurl: sanitized.siteurl,
      version: sanitized.version,
      release: sanitized.release,
    };
    return {
      mimeType: 'application/json',
      text: JSON.stringify(prunedInfo, null, 2),
    };
  }),

  // 2. Template Route: moodle://courses/{courseId}/syllabus
  templateRoute(
    /^moodle:\/\/courses\/(\d+)\/syllabus$/,
    (m) => ({ courseId: parseInt(m[1], 10) }),
    async ({ courseId }, client, token) => {
      const contents = await client.callFunction('core_course_get_contents', { courseid: courseId }, token);

      let markdown = `# Course Syllabus (ID: ${courseId})\n\n`;
      if (Array.isArray(contents)) {
        for (const section of contents) {
          const safeSecName = semanticPruner.sanitizeUntrustedContent(String(section.name || 'General'));
          markdown += `## ${safeSecName}\n`;
          if (section.summary) {
            markdown += `${semanticPruner.sanitizeUntrustedContent(semanticPruner.htmlToMarkdown(section.summary))}\n\n`;
          }
          if (Array.isArray(section.modules) && section.modules.length > 0) {
            markdown += `### Activities & Modules:\n`;
            for (const mod of section.modules) {
              const safeModName = semanticPruner.sanitizeUntrustedContent(String(mod.name ?? ''));
              markdown += `- **${safeModName}** (${mod.modname || 'module'})\n`;
              if (mod.description) {
                markdown += `  ${semanticPruner.sanitizeUntrustedContent(semanticPruner.htmlToMarkdown(mod.description).replace(/\n/g, ' '))}\n`;
              }
            }
            markdown += '\n';
          }
        }
      }

      return {
        mimeType: 'text/markdown',
        text: markdown.trim(),
      };
    }
  ),

  // 3. Template Route: moodle://courses/{courseId}/contents
  templateRoute(
    /^moodle:\/\/courses\/(\d+)\/contents$/,
    (m) => ({ courseId: parseInt(m[1], 10) }),
    async ({ courseId }, client, token) => {
      const rawContents = await client.callFunction('core_course_get_contents', { courseid: courseId }, token);
      const sanitized = semanticPruner.stripSensitiveFields(rawContents);
      const pruned = semanticPruner.pruneCourseContents(sanitized);

      return {
        mimeType: 'application/json',
        text: JSON.stringify(pruned, null, 2),
      };
    }
  ),

  // 4. Template Route: moodle://skills/{name}
  templateRoute(
    /^moodle:\/\/skills\/([a-z0-9-]+)$/,
    (m) => ({ name: m[1] }),
    async ({ name }, _client, _token, profile = 'all') => {
      const skill = readBundledSkill(name, profile);
      if (!skill) {
        throw new Error(`Skill '${name}' not found or not permitted for profile '${profile}'.`);
      }
      return {
        mimeType: 'text/markdown',
        text: skill.markdown,
      };
    }
  ),

  // 5. Template Route: skill://{name}/SKILL.md (io.modelcontextprotocol/skills canonical URI)
  templateRoute(
    /^skill:\/\/([a-z0-9-]+)\/SKILL\.md$/,
    (m) => ({ name: m[1] }),
    async ({ name }, _client, _token, profile = 'all') => {
      const skill = readBundledSkill(name, profile);
      if (!skill) {
        throw new Error(`Skill '${name}' not found or not permitted for profile '${profile}'.`);
      }
      return {
        mimeType: 'text/markdown',
        text: skill.markdown,
      };
    }
  ),
];

/**
 * Read a resource by URI and return its text content via the declarative router.
 */
export async function readResource(
  uri: string,
  client: MoodleClient,
  token?: string,
  profile: RoleProfile = 'all'
): Promise<{ uri: string; mimeType: string; text: string }> {
  for (const route of resourceRoutes) {
    const params = route.match(uri);
    if (params !== null) {
      const result = await route.handler(params, client, token, profile);
      return {
        uri,
        mimeType: result.mimeType,
        text: result.text,
      };
    }
  }

  throw new Error(`Resource not found: ${uri}`);
}
