import { studentTools } from './student/index.js';
import { teacherTools } from './teacher/index.js';
import { adminTools } from './admin/index.js';
import { discoveryTools } from './discovery/index.js';
import { McpToolDefinition, RoleProfile } from './types.js';
import { ToolRegistry } from './registry.js';

export * from './types.js';
export * from './mutation-guard.js';
export * from './registry.js';
export { studentTools } from './student/index.js';
export { teacherTools } from './teacher/index.js';
export { adminTools } from './admin/index.js';
export { discoveryTools } from './discovery/index.js';

export const allTools: McpToolDefinition[] = [
  ...studentTools,
  ...teacherTools,
  ...adminTools,
  ...discoveryTools,
];

export const defaultToolRegistry = new ToolRegistry(allTools);

const CODE_MODE_TOOLS = new Set(['moodle_execute_function', 'moodle_execute_script']);

/**
 * ToolRegistry enabling discovery execution & QuickJS Code Mode on the teacher profile
 * when explicitly opted in via --enable-code-mode / MOODLE_ENABLE_CODE_MODE=true.
 */
export const codeModeToolRegistry = new ToolRegistry(
  allTools.map((tool) =>
    CODE_MODE_TOOLS.has(tool.name) && !tool.profiles.includes('teacher')
      ? { ...tool, profiles: [...tool.profiles, 'teacher'] }
      : tool
  )
);

/**
 * Filter tools by active RoleProfile.
 */
export function getToolsForProfile(profile: RoleProfile = 'all'): McpToolDefinition[] {
  return defaultToolRegistry.getToolsForProfile(profile);
}
