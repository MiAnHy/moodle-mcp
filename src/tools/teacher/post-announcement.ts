import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { executeMutatingTool, mutationSchemaFields } from '../mutation-guard.js';
import { formatMcpError } from '../../moodle/errors.js';
import { stripSensitiveFields } from '../../transformers/sanitizer.js';
import { mutationOrPreviewOutputSchema } from '../output-schemas.js';

export const postAnnouncementTool: McpToolDefinition = {
  name: 'moodle_post_announcement',
  description:
    'Post an announcement or start a new discussion in a course forum with Two-Phase Mutation safeguards.',
  profiles: ['teacher', 'admin', 'all'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  outputSchema: mutationOrPreviewOutputSchema,
  schema: z.object({
    forumid: z.number().describe('Moodle forum ID to post the announcement into.'),
    subject: z.string().describe('Title or subject of the announcement.'),
    message: z.string().describe('Body message text of the announcement (HTML or plain text).'),
    groupid: z
      .number()
      .optional()
      .describe(
        'Optional Moodle group ID for group-mode forums (omit or 0 for active/default group, -1 for all participants).'
      ),
    ...mutationSchemaFields,
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    try {
      return await executeMutatingTool(
        params,
        () => ({
          action: 'mod_forum_add_discussion',
          forumid: params.forumid,
          groupid: params.groupid,
          subject: params.subject,
          message_preview: params.message,
        }),
        async () => {
          const payload: Record<string, any> = {
            forumid: params.forumid,
            subject: params.subject,
            message: params.message,
          };
          if (params.groupid !== undefined) {
            payload.groupid = params.groupid;
          }

          const rawRes = await context.client.callFunction(
            'mod_forum_add_discussion',
            payload,
            context.token
          );

          const cleaned = stripSensitiveFields(rawRes);
          return {
            success: true,
            action: 'mod_forum_add_discussion',
            forumid: params.forumid,
            groupid: params.groupid,
            discussionid: cleaned?.discussionid,
            warnings: Array.isArray(cleaned?.warnings) ? cleaned.warnings : [],
            subject: params.subject,
            message: 'Announcement successfully posted to Moodle.',
          };
        },
        {
          toolName: 'moodle_post_announcement',
          riskTier: 'Tier 1 (Low-impact State Mutation)',
          context,
        }
      );
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_post_announcement',
        functionName: 'mod_forum_add_discussion',
      });
    }
  },
};
