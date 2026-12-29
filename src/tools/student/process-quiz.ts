import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { executeMutatingTool, mutationSchemaFields } from '../mutation-guard.js';
import { formatMcpError } from '../../moodle/errors.js';
import { stripSensitiveFields } from '../../transformers/sanitizer.js';
import { mutationOrPreviewOutputSchema } from '../output-schemas.js';

export const processQuizTool: McpToolDefinition = {
  name: 'moodle_process_quiz_attempt',
  description:
    'Save responses for a quiz attempt or finalize and submit the entire attempt for grading. Protected by Two-Phase Mutation confirmation.',
  profiles: ['student', 'all'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  outputSchema: mutationOrPreviewOutputSchema,
  schema: z.object({
    attemptid: z.number().describe('The active quiz attempt ID in Moodle.'),
    data: z
      .array(
        z.object({
          name: z.string().describe('Form slot field name (e.g. q1:1_answer, q1:1_:sequencecheck).'),
          value: z.string().describe('Answer response value.'),
        })
      )
      .optional()
      .default([])
      .describe('Array of question answer slots and :sequencecheck fields to save.'),
    finishattempt: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        'If true, finalizes and submits the quiz attempt for grading (Tier 2). If false, saves answers as draft (Tier 1).'
      ),
    timeup: z
      .boolean()
      .optional()
      .default(false)
      .describe('Whether the attempt time has expired.'),
    preflightdata: z
      .array(
        z.object({
          name: z.string(),
          value: z.string(),
        })
      )
      .optional()
      .default([])
      .describe('Optional preflight data required by quiz access rules.'),
    ...mutationSchemaFields,
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    const riskTier = params.finishattempt
      ? 'Tier 2 (Academic Mutation)'
      : 'Tier 1 (Low-impact State Mutation)';

    try {
      return await executeMutatingTool(
        params,
        () => ({
          action: 'mod_quiz_process_attempt',
          attemptid: params.attemptid,
          answers_count: params.data.length,
          slots_preview: (params.data || []).map((d: { name: string; value: string }) => d.name),
          finishattempt: params.finishattempt,
          timeup: params.timeup,
          risk_tier: riskTier,
          notice: params.finishattempt
            ? 'FINAL SUBMISSION: Finalizing this attempt locks all answers and submits for grading.'
            : 'Intermediate save: Responses will be saved; you may continue the attempt.',
        }),
        async () => {
          const callParams: Record<string, any> = {
            attemptid: params.attemptid,
            data: params.data,
            finishattempt: params.finishattempt ? 1 : 0,
            timeup: params.timeup ? 1 : 0,
          };
          if (params.preflightdata && params.preflightdata.length > 0) {
            callParams.preflightdata = params.preflightdata;
          }

          const rawResult = await context.client.callFunction(
            'mod_quiz_process_attempt',
            callParams,
            context.token
          );

          return stripSensitiveFields({
            attemptid: params.attemptid,
            finished: params.finishattempt,
            result: rawResult,
          });
        },
        {
          toolName: 'moodle_process_quiz_attempt',
          riskTier,
          context,
        }
      );
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_process_quiz_attempt',
        functionName: 'mod_quiz_process_attempt',
      });
    }
  },
};
