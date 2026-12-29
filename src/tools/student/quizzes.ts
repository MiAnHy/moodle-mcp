import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { formatMcpError } from '../../moodle/errors.js';
import { stripSensitiveFields, sanitizeUntrustedContent } from '../../transformers/sanitizer.js';
import { htmlToMarkdown } from '../../transformers/html-to-markdown.js';
import { quizListOutputSchema } from '../output-schemas.js';

export const getQuizzesTool: McpToolDefinition = {
  name: 'moodle_get_quizzes',
  description:
    'Retrieve quiz activities for specified courses, including opening/closing dates, time limits, and attempt rules.',
  profiles: ['student', 'teacher', 'all'],
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  outputSchema: quizListOutputSchema,
  schema: z.object({
    courseids: z
      .array(z.number())
      .min(1)
      .describe('List of course IDs to retrieve quizzes for.'),
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    try {
      const rawResult = await context.client.callFunction(
        'mod_quiz_get_quizzes_by_courses',
        {
          courseids: params.courseids,
        },
        context.token
      );

      const cleaned = stripSensitiveFields(rawResult);
      const quizzesList = cleaned.quizzes || (Array.isArray(cleaned) ? cleaned : []);

      // Format clean response for LLM with untrusted fencing on name and intro
      const formatted = quizzesList.map((q: any) => ({
        id: q.id,
        course: q.course,
        name: sanitizeUntrustedContent(String(q.name ?? '')),
        intro: q.intro ? sanitizeUntrustedContent(htmlToMarkdown(q.intro)) : undefined,
        timeopen: q.timeopen ? new Date(q.timeopen * 1000).toISOString() : null,
        timeclose: q.timeclose ? new Date(q.timeclose * 1000).toISOString() : null,
        timelimit_seconds: q.timelimit || 0,
        attempts_allowed: q.attempts || 0,
        grademethod: q.grademethod,
        grade: q.grade,
      }));

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(formatted, null, 2),
          },
        ],
      };
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_get_quizzes',
        functionName: 'mod_quiz_get_quizzes_by_courses',
      });
    }
  },
};
