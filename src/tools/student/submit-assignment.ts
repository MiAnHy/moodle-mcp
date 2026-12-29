import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { executeMutatingTool, mutationSchemaFields } from '../mutation-guard.js';
import { formatMcpError } from '../../moodle/errors.js';
import { stripSensitiveFields } from '../../transformers/sanitizer.js';
import { mutationOrPreviewOutputSchema } from '../output-schemas.js';

export const submitAssignmentTool: McpToolDefinition = {
  name: 'moodle_submit_assignment',
  description:
    'Submit an assignment response (online text or draft files) for grading or draft saving. Protected by Two-Phase Mutation confirmation.',
  profiles: ['student', 'all'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  outputSchema: mutationOrPreviewOutputSchema,
  schema: z.object({
    assignmentid: z.number().describe('The ID of the assignment in Moodle.'),
    onlinetext: z.string().optional().default('').describe('The submission text content (HTML or plain text).'),
    format: z
      .number()
      .optional()
      .default(1)
      .describe('Text format: 1 for HTML (standard), 0 for plain text.'),
    fileitemid: z
      .number()
      .optional()
      .default(0)
      .describe('Draft file area item ID if attaching previously uploaded files.'),
    submit_for_grading: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        'If true, locks and submits the assignment permanently for grading (accepts submission statement). If false, saves as draft.'
      ),
    ...mutationSchemaFields,
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    try {
      return await executeMutatingTool(
        params,
        () => ({
          action: 'mod_assign_save_submission',
          assignmentid: params.assignmentid,
          submit_for_grading: params.submit_for_grading,
          will_lock_submission: params.submit_for_grading,
          text_length: params.onlinetext.length,
          text_preview: params.onlinetext.slice(0, 120),
          format: params.format,
          fileitemid: params.fileitemid,
          risk_tier: 'Tier 2 (Academic Mutation)',
          notice: params.submit_for_grading
            ? 'FINAL SUBMISSION: Submitting for grading cannot be undone. Verify all content carefully.'
            : 'Draft submission: Content will be saved and can be edited later before the due date.',
        }),
        async () => {
          const plugindata: Record<string, any> = {
            onlinetext_editor: {
              text: params.onlinetext,
              format: params.format,
              itemid: params.fileitemid || 0,
            },
          };

          if (params.fileitemid) {
            plugindata.files_filemanager = params.fileitemid;
          }

          const saveRes = await context.client.callFunction(
            'mod_assign_save_submission',
            {
              assignmentid: params.assignmentid,
              plugindata,
            },
            context.token
          );

          if (params.submit_for_grading) {
            const submitRes = await context.client.callFunction(
              'mod_assign_submit_for_grading',
              {
                assignmentid: params.assignmentid,
                acceptsubmissionstatement: 1,
              },
              context.token
            );
            return stripSensitiveFields({
              status: 'submitted_for_grading',
              save_result: saveRes,
              submission_result: submitRes,
            });
          }

          return stripSensitiveFields({
            status: 'saved_as_draft',
            save_result: saveRes,
          });
        },
        {
          toolName: 'moodle_submit_assignment',
          riskTier: 'Tier 2 (Academic Mutation)',
          context,
        }
      );
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_submit_assignment',
        functionName: 'mod_assign_save_submission',
      });
    }
  },
};
