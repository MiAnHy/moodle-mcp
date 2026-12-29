import { z } from 'zod';
import { parseHTML } from 'linkedom';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { formatMcpError } from '../../moodle/errors.js';
import { htmlToMarkdown } from '../../transformers/html-to-markdown.js';
import { quizAttemptDataOutputSchema } from '../output-schemas.js';
import { sanitizeUntrustedContent, stripSensitiveFields } from '../../transformers/sanitizer.js';

export interface ExtractedQuizField {
  tag: 'input' | 'select' | 'textarea';
  name: string;
  type: string;
  value?: string;
  checked?: boolean;
  label?: string;
  options?: Array<{ value: string; text: string; selected: boolean }>;
}

/**
 * Extracts raw form controls (including hidden :sequencecheck tokens and answer slots)
 * from Moodle question HTML BEFORE converting visible question content to Markdown.
 */
const MAX_QUIZ_HTML_BYTES = 512 * 1024; // 512KB cap

export function extractQuizQuestionControls(rawHtml: string): {
  fields: ExtractedQuizField[];
  promptMarkdown: string;
} {
  if (!rawHtml || typeof rawHtml !== 'string') {
    return {
      fields: [],
      promptMarkdown: sanitizeUntrustedContent(''),
    };
  }

  const boundedHtml =
    rawHtml.length > MAX_QUIZ_HTML_BYTES ? rawHtml.slice(0, MAX_QUIZ_HTML_BYTES) : rawHtml;

  const { document } = parseHTML(`<!DOCTYPE html><html><body>${boundedHtml}</body></html>`);
  const fields: ExtractedQuizField[] = [];

  // Pre-index label[for] elements in O(N) to avoid O(N^2) querySelector per input
  const labelByFor = new Map<string, string>();
  for (const labelEl of Array.from(document.querySelectorAll('label[for]')) as any[]) {
    const forId = labelEl.getAttribute('for');
    const text = labelEl.textContent?.trim();
    if (forId && text && !labelByFor.has(forId)) {
      labelByFor.set(forId, text);
    }
  }

  const inputs = Array.from(document.querySelectorAll('input')) as any[];
  for (const input of inputs) {
    const name = input.getAttribute('name');
    if (!name) continue;
    const type = (input.getAttribute('type') || 'text').toLowerCase();
    const value = input.getAttribute('value') ?? undefined;
    const checked = input.hasAttribute('checked') ? true : undefined;

    let label: string | undefined;
    if (type !== 'hidden') {
      const id = input.getAttribute('id');
      if (id) {
        label = labelByFor.get(id);
      }
      if (!label && input.parentElement?.textContent) {
        const parentText = input.parentElement.textContent.trim();
        if (parentText && parentText.length <= 200) {
          label = parentText;
        }
      }
      if (label) {
        label = sanitizeUntrustedContent(label);
      }
    }

    fields.push({
      tag: 'input',
      name,
      type,
      ...(value !== undefined ? { value } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(label ? { label } : {}),
    });
  }

  const textareas = Array.from(document.querySelectorAll('textarea')) as any[];
  for (const ta of textareas) {
    const name = ta.getAttribute('name');
    if (!name) continue;
    fields.push({
      tag: 'textarea',
      name,
      type: 'textarea',
      value: ta.textContent || '',
    });
  }

  const selects = Array.from(document.querySelectorAll('select')) as any[];
  for (const sel of selects) {
    const name = sel.getAttribute('name');
    if (!name) continue;
    const options = Array.from(sel.querySelectorAll('option') as any[]).map((opt: any) => ({
      value: opt.getAttribute('value') ?? '',
      text: sanitizeUntrustedContent((opt.textContent || '').trim()),
      selected: opt.hasAttribute('selected'),
    }));
    fields.push({
      tag: 'select',
      name,
      type: 'select',
      options,
    });
  }

  // Remove hidden inputs, scripts, and styles before converting visible stem to Markdown
  for (const el of Array.from(document.querySelectorAll('script, style, input[type="hidden"]')) as any[]) {
    el.remove();
  }

  const visibleHtml = document.body?.innerHTML || rawHtml;
  const promptMarkdown = sanitizeUntrustedContent(htmlToMarkdown(visibleHtml));

  return { fields, promptMarkdown };
}

export const quizAttemptDataTool: McpToolDefinition = {
  name: 'moodle_get_quiz_attempt_data',
  description:
    'Retrieve quiz attempt page questions with extracted raw form field names (including :sequencecheck tokens) and fenced question Markdown.',
  profiles: ['student', 'all'],
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  outputSchema: quizAttemptDataOutputSchema,
  schema: z.object({
    attemptid: z.number().describe('The active quiz attempt ID.'),
    page: z.number().optional().default(0).describe('Zero-based quiz page number (default 0).'),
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
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    try {
      const reqParams: Record<string, any> = {
        attemptid: params.attemptid,
        page: params.page ?? 0,
      };
      if (params.preflightdata && params.preflightdata.length > 0) {
        reqParams.preflightdata = params.preflightdata;
      }

      const raw = await context.client.callFunction(
        'mod_quiz_get_attempt_data',
        reqParams,
        context.token
      );

      const cleaned = stripSensitiveFields(raw);
      const rawQuestions = Array.isArray(cleaned?.questions) ? cleaned.questions : [];

      const questions = rawQuestions.map((q: any) => {
        const extracted = extractQuizQuestionControls(String(q.html || ''));
        return {
          slot: q.slot,
          type: q.type,
          page: q.page,
          sequencecheck: q.sequencecheck,
          number: q.number,
          mark: q.mark,
          flagged: q.flagged,
          status: q.status,
          prompt: extracted.promptMarkdown,
          fields: extracted.fields,
        };
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                attempt: cleaned?.attempt,
                nextpage: cleaned?.nextpage,
                messages: cleaned?.messages,
                questions,
                warnings: Array.isArray(cleaned?.warnings) ? cleaned.warnings : [],
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_get_quiz_attempt_data',
        functionName: 'mod_quiz_get_attempt_data',
      });
    }
  },
};
