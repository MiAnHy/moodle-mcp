import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { pruneUsers } from '../../transformers/user-pruner.js';
import { formatMcpError } from '../../moodle/errors.js';
import { userListOutputSchema } from '../output-schemas.js';

export const searchUsersTool: McpToolDefinition = {
  name: 'moodle_search_users',
  description: 'Search Moodle user accounts by email, username, firstname, or lastname.',
  profiles: ['admin', 'all'],
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  outputSchema: userListOutputSchema,
  schema: z.object({
    key: z
      .enum(['email', 'username', 'firstname', 'lastname', 'id'])
      .optional()
      .default('email')
      .describe('Field to search by.'),
    value: z.string().describe('Search value or query pattern.'),
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    try {
      const raw = await context.client.callFunction(
        'core_user_get_users',
        {
          criteria: [{ key: params.key, value: params.value }],
        },
        context.token
      );

      const usersList = raw?.users ?? (Array.isArray(raw) ? raw : []);
      const pruned = pruneUsers(usersList);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(pruned, null, 2),
          },
        ],
      };
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_search_users',
        functionName: 'core_user_get_users',
      });
    }
  },
};
