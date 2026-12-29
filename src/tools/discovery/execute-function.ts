import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { executeMutatingTool, mutationSchemaFields } from '../mutation-guard.js';
import { formatMcpError } from '../../moodle/errors.js';
import { FunctionCatalogService } from './catalog.js';
import { stripSensitiveFields } from '../../transformers/sanitizer.js';
import { AuditLogger } from '../../security/audit-logger.js';
import { executeFunctionOutputSchema } from '../output-schemas.js';

export const executeFunctionTool: McpToolDefinition = {
  name: 'moodle_execute_function',
  description:
    'Dynamically invoke any Moodle Core Web Service function with parameter validation and Two-Phase Mutation safeguards.',
  profiles: ['all', 'admin', 'teacher'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  outputSchema: executeFunctionOutputSchema,
  schema: z.object({
    function_name: z.string().describe('Exact name of the Moodle web service function to invoke.'),
    parameters: z
      .record(z.string(), z.any())
      .optional()
      .default({})
      .describe('Key-value map of arguments to pass to the Moodle function.'),
    ...mutationSchemaFields,
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    const catalog = FunctionCatalogService.getInstance();
    const auditLogger = AuditLogger.getInstance();
    const canonicalName = catalog.describe(params.function_name)?.name || params.function_name.trim();

    if (!catalog.isAllowed(params.function_name)) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: `Execution of '${params.function_name}' is forbidden by Moodle MCP security policy.`,
            }),
          },
        ],
        isError: true,
      };
    }

    const isMutating = catalog.isMutating(params.function_name);
    const riskTier = catalog.getRiskTier(params.function_name);

    if (isMutating) {
      try {
        return await executeMutatingTool(
          params,
          () => ({
            action: canonicalName,
            parameters: params.parameters,
            is_mutating: true,
            risk_tier: riskTier,
          }),
          async () => {
            const rawResult = await context.client.callFunction(
              canonicalName,
              params.parameters,
              context.token
            );
            return stripSensitiveFields(rawResult);
          },
          {
            toolName: 'moodle_execute_function',
            riskTier,
            context,
          }
        );
      } catch (err: any) {
        return formatMcpError(err, {
          toolName: 'moodle_execute_function',
          functionName: canonicalName,
        });
      }
    }

    const startTime = Date.now();
    try {
      const rawResult = await context.client.callFunction(
        canonicalName,
        params.parameters,
        context.token
      );

      const cleaned = stripSensitiveFields(rawResult);

      await auditLogger.log({
        tool: 'moodle_execute_function',
        function: canonicalName,
        riskTier,
        user: context.userId ? { id: context.userId } : undefined,
        phase: 'READ_EXECUTE',
        status: 'SUCCESS',
        durationMs: Date.now() - startTime,
        sanitizedParams: params.parameters,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(cleaned, null, 2),
          },
        ],
      };
    } catch (err: any) {
      await auditLogger.log({
        tool: 'moodle_execute_function',
        function: canonicalName,
        riskTier,
        user: context.userId ? { id: context.userId } : undefined,
        phase: 'READ_EXECUTE',
        status: 'ERROR',
        durationMs: Date.now() - startTime,
        sanitizedParams: params.parameters,
        error: err?.message || String(err),
      });

      return formatMcpError(err, {
        toolName: 'moodle_execute_function',
        functionName: canonicalName,
      });
    }
  },
};
