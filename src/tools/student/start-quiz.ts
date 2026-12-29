import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { executeMutatingTool, mutationSchemaFields } from '../mutation-guard.js';
import { formatMcpError } from '../../moodle/errors.js';
import { stripSensitiveFields } from '../../transformers/sanitizer.js';
import { mutationOrPreviewOutputSchema } from '../output-schemas.js';

export const startQuizTool: McpToolDefinition = {
  name: 'moodle_start_quiz',
  description:
    'Start a new quiz attempt or automatically resume an existing in-progress attempt for the authenticated student. Protected by Two-Phase Mutation confirmation.',
  profiles: ['student', 'all'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  outputSchema: mutationOrPreviewOutputSchema,
  schema: z.object({
    quizid: z.number().describe('The Moodle quiz instance ID.'),
    preflightdata: z
      .array(
        z.object({
          name: z.string().describe('Preflight form key (e.g. quizpassword).'),
          value: z.string().describe('Preflight value.'),
        })
      )
      .optional()
      .default([])
      .describe('Optional preflight data required by quiz access rules (e.g., quiz password).'),
    forcenew: z
      .boolean()
      .optional()
      .default(false)
      .describe('Whether to force a new attempt (only permitted for teacher previews in Moodle).'),
    ...mutationSchemaFields,
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    try {
      return await executeMutatingTool(
        params,
        () => ({
          action: 'mod_quiz_start_attempt',
          quizid: params.quizid,
          forcenew: params.forcenew,
          has_preflight_data: (params.preflightdata || []).length > 0,
          risk_tier: 'Tier 2 (Academic Mutation)',
        }),
        async () => {
          if (!params.forcenew) {
            const existingRaw = await context.client.callFunction(
              'mod_quiz_get_user_attempts',
              {
                quizid: params.quizid,
                status: 'unfinished',
              },
              context.token
            );
            const openAttempts = Array.isArray(existingRaw?.attempts)
              ? existingRaw.attempts
              : Array.isArray(existingRaw)
              ? existingRaw
              : [];

            if (openAttempts.length > 0) {
              const latestOpen = openAttempts[openAttempts.length - 1];
              return stripSensitiveFields({
                resumed: true,
                attempt: latestOpen,
                attemptid: latestOpen.id,
                message: 'Resumed existing in-progress quiz attempt.',
              });
            }
          }

          const startParams: Record<string, any> = {
            quizid: params.quizid,
            forcenew: params.forcenew ? 1 : 0,
          };
          if (params.preflightdata && params.preflightdata.length > 0) {
            startParams.preflightdata = params.preflightdata;
          }

          const rawRes = await context.client.callFunction(
            'mod_quiz_start_attempt',
            startParams,
            context.token
          );

          const cleaned = stripSensitiveFields(rawRes);
          const attempt = cleaned?.attempt ?? cleaned;
          return {
            resumed: false,
            attempt,
            attemptid: attempt?.id,
            warnings: Array.isArray(cleaned?.warnings) ? cleaned.warnings : [],
          };
        },
        {
          toolName: 'moodle_start_quiz',
          riskTier: 'Tier 2 (Academic Mutation)',
          context,
        }
      );
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_start_quiz',
        functionName: 'mod_quiz_start_attempt',
      });
    }
  },
};
