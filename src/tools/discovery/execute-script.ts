import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { McpToolDefinition, McpToolResult, ToolExecutionContext } from '../types.js';
import { FunctionCatalogService } from './catalog.js';
import { AuditLogger } from '../../security/audit-logger.js';
import { sha256Hex, stableStringify, timingSafeHexEqual } from '../../security/canonical-json.js';
import { sanitizeUntrustedContent, stripSensitiveFields } from '../../transformers/sanitizer.js';
import { MoodleAuthError, formatMcpError } from '../../moodle/errors.js';
import { executeScriptOutputSchema } from '../output-schemas.js';

export interface StagedMutation {
  id: number;
  function_name: string;
  parameters: any;
  risk_tier: string;
  status: string;
}

interface StoredStagedPlan {
  planId: string;
  planHash: string;
  codeHash: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  stagedMutations: StagedMutation[];
}

const MAX_CALLS_PER_SCRIPT = 25;
const MAX_CUMULATIVE_RESPONSE_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_SERIALIZED_OUTPUT_CHARS = 64 * 1024; // 64KB
const MAX_ARRAY_ITEMS = 10_000;
const MAX_SANITIZE_DEPTH = 64;
const PLAN_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_STORED_PLANS = 500;
const MAX_PLANS_PER_SESSION = 25;

const stagedPlanStore = new Map<string, StoredStagedPlan>();
let idleQuickJsWorker: Worker | null = null;

function acquireQuickJsWorker(): Worker {
  if (idleQuickJsWorker) {
    const w = idleQuickJsWorker;
    idleQuickJsWorker = null;
    w.ref();
    return w;
  }
  return new Worker(resolveQuickJsWorkerUrl());
}

function releaseQuickJsWorker(w: Worker, healthy: boolean): void {
  w.removeAllListeners('message');
  w.removeAllListeners('error');
  w.removeAllListeners('exit');
  if (healthy && !idleQuickJsWorker) {
    w.unref();
    idleQuickJsWorker = w;
  } else {
    w.terminate().catch(() => {});
  }
}

function pruneExpiredPlans(now = Date.now(), tokenHashForQuota?: string): void {
  for (const [id, plan] of stagedPlanStore.entries()) {
    if (plan.expiresAt <= now) {
      stagedPlanStore.delete(id);
    }
  }
  if (tokenHashForQuota) {
    const sessionPlanIds: string[] = [];
    for (const [id, plan] of stagedPlanStore.entries()) {
      if (plan.tokenHash === tokenHashForQuota) {
        sessionPlanIds.push(id);
      }
    }
    while (sessionPlanIds.length >= MAX_PLANS_PER_SESSION) {
      const oldestSessionPlanId = sessionPlanIds.shift();
      if (oldestSessionPlanId) {
        stagedPlanStore.delete(oldestSessionPlanId);
      }
    }
  }
  while (stagedPlanStore.size >= MAX_STORED_PLANS) {
    const oldestKey = stagedPlanStore.keys().next().value;
    if (!oldestKey) break;
    stagedPlanStore.delete(oldestKey);
  }
}

function safeJsonStringify(val: unknown, space?: number): string {
  return JSON.stringify(
    val ?? null,
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
    space
  );
}

export { stableStringify };

function sanitizeOutputsRecursively<T = any>(
  val: T,
  seen = new WeakSet<object>(),
  depth = 0
): T {
  if (val === null || val === undefined) {
    return val;
  }
  if (typeof val === 'bigint') {
    return val.toString() as unknown as T;
  }
  if (typeof val === 'string') {
    return sanitizeUntrustedContent(val) as unknown as T;
  }
  if (typeof val !== 'object') {
    return val;
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[MaxDepth]' as unknown as T;
  }
  if (seen.has(val as object)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(val as object);

  if (Array.isArray(val)) {
    const limit = Math.min(val.length, MAX_ARRAY_ITEMS);
    const out: any[] = [];
    for (let i = 0; i < limit; i++) {
      out.push(sanitizeOutputsRecursively(val[i], seen, depth + 1));
    }
    if (val.length > MAX_ARRAY_ITEMS) {
      out.push(`[Truncated: array length ${val.length} exceeded ${MAX_ARRAY_ITEMS}]`);
    }
    return out as unknown as T;
  }

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val as Record<string, any>)) {
    const safeKey = k.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    out[safeKey] = sanitizeOutputsRecursively(v, seen, depth + 1);
  }
  return out as T;
}

function truncateString(text: string, maxChars = MAX_SERIALIZED_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [TRUNCATED: exceeded ${maxChars} chars]`;
}

function resolveQuickJsWorkerUrl(): URL {
  const adjacentUrl = new URL('./quickjs-worker.js', import.meta.url);
  if (fs.existsSync(adjacentUrl)) {
    return adjacentUrl;
  }
  return pathToFileURL(path.resolve(process.cwd(), 'dist/tools/discovery/quickjs-worker.js'));
}

export const executeScriptTool: McpToolDefinition = {
  name: 'moodle_execute_script',
  description:
    'Execute a sandboxed JavaScript script in an isolated WebAssembly QuickJS runtime. Provides programmatic tool orchestration (Code Mode) with zero network/disk access and frozen Staged Transaction Journaling for safe mutations.',
  profiles: ['all', 'admin'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  outputSchema: executeScriptOutputSchema,
  schema: z.object({
    code: z
      .string()
      .optional()
      .describe(
        'JavaScript source code to execute (required on dry_run: true). Call moodle.call(functionName, params) synchronously (do NOT use async/await) and console.log().'
      ),
    dry_run: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        'If true (default), state-changing mutations are staged and returned with a plan_id and plan_hash.'
      ),
    confirm: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        'Must be explicitly true alongside dry_run: false, plan_id, and plan_hash to commit staged mutations.'
      ),
    plan_id: z
      .string()
      .optional()
      .describe('Staged plan ID returned from the dry_run preview.'),
    plan_hash: z
      .string()
      .optional()
      .describe('Cryptographic SHA-256 plan_hash returned from the dry_run preview.'),
    timeout_ms: z
      .number()
      .optional()
      .default(5000)
      .describe('Execution timeout in milliseconds (min 500, max 15000). Default is 5000ms.'),
  }),
  execute: async (params, context: ToolExecutionContext): Promise<McpToolResult> => {
    const catalog = FunctionCatalogService.getInstance();
    const auditLogger = AuditLogger.getInstance();
    const startTime = Date.now();
    const tokenHash = sha256Hex(context.token || 'anon');

    // --- PHASE 2: FROZEN STAGED MUTATION COMMIT (NEVER RE-RUNS QUICKJS) ---
    if (!params.dry_run && params.confirm) {
      try {
        if (!params.plan_id || !params.plan_hash) {
          throw new MoodleAuthError(
            'Confirmation rejected: plan_id and plan_hash from a prior dry_run preview are required.',
            'missing_plan_digest'
          );
        }

        pruneExpiredPlans();
        // Verify ownership BEFORE deleting so an unauthorized session cannot destroy a victim's plan.
        // Delete synchronously before any await to prevent concurrent same-session replay races.
        const storedPlan = stagedPlanStore.get(params.plan_id);

        if (!storedPlan || storedPlan.expiresAt <= Date.now()) {
          if (storedPlan) stagedPlanStore.delete(params.plan_id);
          throw new MoodleAuthError(
            'Confirmation rejected: Staged plan not found, already consumed, or expired.',
            'invalid_or_consumed_plan'
          );
        }

        if (!timingSafeHexEqual(storedPlan.tokenHash, tokenHash)) {
          throw new MoodleAuthError(
            'Confirmation rejected: Staged plan belongs to a different authenticated session.',
            'plan_session_mismatch'
          );
        }

        stagedPlanStore.delete(params.plan_id);

        if (!timingSafeHexEqual(storedPlan.planHash, params.plan_hash)) {
          throw new MoodleAuthError(
            'Confirmation rejected: plan_hash does not match the staged mutation plan.',
            'plan_hash_mismatch'
          );
        }

        if (params.code !== undefined) {
          const incomingCodeHash = sha256Hex(params.code);
          if (!timingSafeHexEqual(storedPlan.codeHash, incomingCodeHash)) {
            throw new MoodleAuthError(
              'Confirmation rejected: Script code was modified after preview generation.',
              'code_tampered_after_preview'
            );
          }
        }

        const commitResults: Array<{
          id: number;
          function_name: string;
          risk_tier: string;
          result: any;
        }> = [];

        if (process.env.MOODLE_READ_ONLY === 'true') {
          throw new MoodleAuthError(
            'Write operations are disabled because MOODLE_READ_ONLY=true.',
            'read_only_mode'
          );
        }

        for (const mutation of storedPlan.stagedMutations) {
          if (!catalog.isAllowed(mutation.function_name)) {
            throw new MoodleAuthError(
              `Execution of '${mutation.function_name}' is forbidden by Moodle MCP security policy.`,
              'policy_forbidden'
            );
          }

          await auditLogger.log({
            tool: 'moodle_execute_script',
            function: mutation.function_name,
            riskTier: mutation.risk_tier,
            user: context.userId ? { id: context.userId } : undefined,
            phase: 'WRITE_INTENT',
            status: 'PENDING_HUMAN_CONFIRMATION',
            durationMs: Date.now() - startTime,
            sanitizedParams: mutation.parameters,
            details: { plan_id: storedPlan.planId },
          });

          try {
            const rawRes = await context.client.callFunction(
              mutation.function_name,
              mutation.parameters,
              context.token
            );
            const cleaned = stripSensitiveFields(rawRes);

            await auditLogger.log({
              tool: 'moodle_execute_script',
              function: mutation.function_name,
              riskTier: mutation.risk_tier,
              user: context.userId ? { id: context.userId } : undefined,
              phase: 'WRITE_COMMIT',
              status: 'SUCCESS',
              sanitizedParams: mutation.parameters,
              details: {
                plan_id: storedPlan.planId,
                plan_hash: storedPlan.planHash,
                staged_id: mutation.id,
              },
            });

            commitResults.push({
              id: mutation.id,
              function_name: mutation.function_name,
              risk_tier: mutation.risk_tier,
              result: sanitizeOutputsRecursively(cleaned),
            });
          } catch (writeErr: any) {
            await auditLogger.log({
              tool: 'moodle_execute_script',
              function: mutation.function_name,
              riskTier: mutation.risk_tier,
              user: context.userId ? { id: context.userId } : undefined,
              phase: 'WRITE_COMMIT',
              status: 'ERROR',
              error: writeErr?.message || String(writeErr),
              sanitizedParams: mutation.parameters,
              details: {
                plan_id: storedPlan.planId,
                plan_hash: storedPlan.planHash,
                staged_id: mutation.id,
              },
            });
            throw writeErr;
          }
        }

        await auditLogger.log({
          tool: 'moodle_execute_script',
          riskTier: 'Tier 2 (Academic Mutation)',
          user: context.userId ? { id: context.userId } : undefined,
          phase: 'TRANSACTION_COMMIT',
          status: 'SUCCESS',
          durationMs: Date.now() - startTime,
          details: {
            plan_id: storedPlan.planId,
            plan_hash: storedPlan.planHash,
            executed_mutations_count: commitResults.length,
          },
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  status: 'SUCCESS',
                  plan_id: storedPlan.planId,
                  plan_hash: storedPlan.planHash,
                  executed_mutations_count: commitResults.length,
                  results: commitResults,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err: any) {
        return formatMcpError(err, {
          toolName: 'moodle_execute_script',
        });
      }
    }

    // --- PHASE 1: SANDBOXED EXECUTION (READS + STAGING ONLY) ---
    if (!params.code || typeof params.code !== 'string' || !params.code.trim()) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              code: 'validation_error',
              message: 'Parameter "code" is required when running moodle_execute_script.',
            }),
          },
        ],
        isError: true,
      };
    }

    if (/\b(?:async\s+function\b|async\s*\(|await\b)/.test(params.code)) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              code: 'validation_error',
              message:
                'async/await is not supported in the QuickJS sandbox. Call moodle.call(functionName, params) synchronously (for example: const res = moodle.call("core_course_get_courses", {});).',
            }),
          },
        ],
        isError: true,
      };
    }

    const stagedMutations: StagedMutation[] = [];
    const scriptLogs: string[] = [];
    let callCount = 0;
    let cumulativeResponseBytes = 0;

    const effectiveTimeout = Math.min(Math.max(params.timeout_ms || 5000, 500), 15000);
    const deadline = Date.now() + effectiveTimeout;

    let worker: Worker | null = null;
    let workerHealthy = false;
    let hardTimer: NodeJS.Timeout | null = null;

    try {
      const workerResult = await new Promise<{
        ok: boolean;
        scriptOutput?: any;
        errorDetails?: any;
        scriptLogs: string[];
      }>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (hardTimer) {
            clearTimeout(hardTimer);
            hardTimer = null;
          }
          fn();
        };

        worker = acquireQuickJsWorker();
        worker.postMessage({ type: 'run', code: params.code, effectiveTimeout });

        hardTimer = setTimeout(() => {
          const w = worker;
          worker = null;
          workerHealthy = false;
          if (w) {
            w.terminate().catch(() => {});
          }
          finish(() =>
            resolve({
              ok: false,
              errorDetails: `InternalError: interrupted (timeout ${effectiveTimeout}ms exceeded)`,
              scriptLogs,
            })
          );
        }, effectiveTimeout + 100);

        worker.on('message', async (msg: any) => {
          if (!msg || typeof msg !== 'object') return;

          if (msg.type === 'done') {
            workerHealthy = true;
            if (Array.isArray(msg.scriptLogs)) {
              scriptLogs.push(...msg.scriptLogs);
            }
            finish(() =>
              resolve({
                ok: Boolean(msg.ok),
                scriptOutput: msg.scriptOutput,
                errorDetails: msg.errorDetails,
                scriptLogs,
              })
            );
            return;
          }

          if (msg.type === 'call') {
            const { id, functionName, functionParams } = msg;
            const reply = (ok: boolean, payload: { value?: any; error?: string }) => {
              try {
                worker?.postMessage({ type: 'call_result', id, ok, ...payload });
              } catch {
                // worker already terminated
              }
            };

            try {
              if (Date.now() > deadline) {
                throw new Error(`Script execution deadline (${effectiveTimeout}ms) exceeded.`);
              }

              callCount++;
              if (callCount > MAX_CALLS_PER_SCRIPT) {
                throw new Error(
                  `Script exceeded maximum allowed moodle.call() invocations (${MAX_CALLS_PER_SCRIPT}).`
                );
              }

              if (typeof functionName !== 'string') {
                throw new Error(
                  `Execution of '${functionName}' is forbidden by Moodle MCP security policy.`
                );
              }

              if (catalog.isUnknown(functionName) && !catalog.isAllowed(functionName)) {
                const suggestions = catalog.search(functionName, 3).map((s) => s.name);
                const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
                throw new Error(`Unknown Moodle function '${functionName}'.${hint}`);
              }

              if (!catalog.isAllowed(functionName)) {
                throw new Error(
                  `Execution of '${functionName}' is forbidden by Moodle MCP security policy.`
                );
              }

              const entry = catalog.describe(functionName);
              if (!entry) {
                const suggestions = catalog.search(functionName, 3).map((s) => s.name);
                const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
                throw new Error(`Unknown Moodle function '${functionName}'.${hint}`);
              }

              const isMutating = catalog.isMutating(functionName);
              const riskTier = catalog.getRiskTier(functionName);

              if (isMutating) {
                const stagedId = stagedMutations.length + 1;
                const stagedItem: StagedMutation = {
                  id: stagedId,
                  function_name: entry.name,
                  parameters: functionParams ?? {},
                  risk_tier: riskTier,
                  status: 'PENDING_HUMAN_CONFIRMATION',
                };
                const projectedBytes = safeJsonStringify([
                  ...stagedMutations,
                  stagedItem,
                ]).length;
                if (projectedBytes > MAX_CUMULATIVE_RESPONSE_BYTES) {
                  throw new Error(
                    `Staged mutation payload exceeded ${MAX_CUMULATIVE_RESPONSE_BYTES} byte limit.`
                  );
                }
                stagedMutations.push(stagedItem);

                reply(true, {
                  value: {
                    staged: true,
                    staged_id: stagedId,
                    function_name: entry.name,
                    status: 'PENDING_HUMAN_CONFIRMATION',
                    message:
                      'Mutation staged in Transaction Journal. Will commit when confirmed with dry_run: false, confirm: true, plan_id, and plan_hash.',
                  },
                });
                return;
              }

              const remainingMs = deadline - Date.now();
              if (remainingMs <= 0) {
                throw new Error(`Script execution deadline (${effectiveTimeout}ms) exceeded.`);
              }

              const rawRes = await Promise.race([
                context.client.callFunction(entry.name, functionParams ?? {}, context.token),
                new Promise<never>((_resolve, rej) =>
                  setTimeout(
                    () => rej(new Error(`Moodle call timed out after ${remainingMs}ms`)),
                    remainingMs
                  )
                ),
              ]);

              const cleaned = stripSensitiveFields(rawRes);
              const approxBytes = Buffer.byteLength(safeJsonStringify(cleaned ?? null), 'utf8');
              cumulativeResponseBytes += approxBytes;
              if (cumulativeResponseBytes > MAX_CUMULATIVE_RESPONSE_BYTES) {
                throw new Error(
                  `Cumulative Moodle response payload exceeded ${MAX_CUMULATIVE_RESPONSE_BYTES} byte limit.`
                );
              }

              reply(true, { value: cleaned });
            } catch (readErr: any) {
              const isAllowedFn = typeof functionName === 'string' && catalog.isAllowed(functionName);
              const entry = isAllowedFn ? catalog.describe(functionName) : undefined;
              const hint =
                entry?.parameters && Object.keys(entry.parameters).length > 0
                  ? ` Expected parameters: ${JSON.stringify(entry.parameters)}`
                  : '';
              reply(false, { error: `${readErr?.message || String(readErr)}.${hint}` });
            }
          }
        });

        worker.on('error', (err) => {
          finish(() => reject(err));
        });

        worker.on('exit', (code) => {
          if (!settled && code !== 0) {
            finish(() =>
              resolve({
                ok: false,
                errorDetails: `QuickJS worker exited unexpectedly (code ${code})`,
                scriptLogs,
              })
            );
          }
        });
      });

      if (!workerResult.ok) {
        const rawErr = workerResult.errorDetails ?? 'Execution error';
        const errorDetails =
          rawErr && typeof rawErr === 'object' && !Array.isArray(rawErr)
            ? {
                name: (rawErr as any).name,
                message: (rawErr as any).message ?? String(rawErr),
              }
            : rawErr;

        await auditLogger.log({
          tool: 'moodle_execute_script',
          riskTier: 'Tier 0 (Safe Read)',
          user: context.userId ? { id: context.userId } : undefined,
          phase: 'READ_EXECUTE',
          status: 'ERROR',
          durationMs: Date.now() - startTime,
          error: typeof errorDetails === 'object' ? safeJsonStringify(errorDetails) : String(errorDetails),
        });

        const safeErrDetails = sanitizeOutputsRecursively(stripSensitiveFields(errorDetails));
        const safeLogs = scriptLogs.map((l) => sanitizeUntrustedContent(truncateString(l, 4096)));

        return {
          content: [
            {
              type: 'text',
              text: safeJsonStringify(
                {
                  error: 'Script execution failed in QuickJS sandbox.',
                  details: safeErrDetails,
                  logs: safeLogs.length > 0 ? safeLogs : undefined,
                },
                2
              ),
            },
          ],
          isError: true,
        };
      }

      const scriptOutput = workerResult.scriptOutput;

      // Fence and strip sensitive keys ONLY at the MCP output boundary
      const scrubbedOutput = sanitizeOutputsRecursively(stripSensitiveFields(scriptOutput));
      const serializedCheck = safeJsonStringify(scrubbedOutput ?? null);
      const boundedOutput =
        serializedCheck.length > MAX_SERIALIZED_OUTPUT_CHARS
          ? sanitizeUntrustedContent(truncateString(serializedCheck))
          : scrubbedOutput;

      const fencedLogs = scriptLogs.map((l) =>
        sanitizeUntrustedContent(truncateString(l, 4096))
      );

      if (stagedMutations.length > 0) {
        const now = Date.now();
        pruneExpiredPlans(now, tokenHash);
        const planId = crypto.randomUUID();
        const codeHash = sha256Hex(params.code);
        const planHash = sha256Hex(
          stableStringify({
            codeHash,
            mutations: stagedMutations,
          })
        );

        stagedPlanStore.set(planId, {
          planId,
          planHash,
          codeHash,
          tokenHash,
          createdAt: now,
          expiresAt: now + PLAN_TTL_MS,
          stagedMutations: stagedMutations.map((m) => ({ ...m })),
        });

        await auditLogger.log({
          tool: 'moodle_execute_script',
          riskTier: 'Tier 2 (Academic Mutation)',
          user: context.userId ? { id: context.userId } : undefined,
          phase: 'DRY_RUN_PREVIEW',
          status: 'PENDING_HUMAN_CONFIRMATION',
          durationMs: Date.now() - startTime,
          details: {
            plan_id: planId,
            plan_hash: planHash,
            staged_mutations_count: stagedMutations.length,
            mutations: stagedMutations.map((m) => m.function_name),
          },
        });

        return {
          content: [
            {
              type: 'text',
              text: safeJsonStringify(
                {
                  preview: true,
                  status: 'PENDING_HUMAN_CONFIRMATION',
                  plan_id: planId,
                  plan_hash: planHash,
                  script_output: boundedOutput,
                  logs: fencedLogs.length > 0 ? fencedLogs : undefined,
                  staged_mutations: stagedMutations,
                  message:
                    'DRY RUN PREVIEW: Mutations staged. Re-invoke with dry_run: false, confirm: true, plan_id, and plan_hash to commit.',
                },
                2
              ),
            },
          ],
        };
      }

      await auditLogger.log({
        tool: 'moodle_execute_script',
        riskTier: 'Tier 0 (Safe Read)',
        user: context.userId ? { id: context.userId } : undefined,
        phase: 'READ_EXECUTE',
        status: 'SUCCESS',
        durationMs: Date.now() - startTime,
        details: {
          calls_count: callCount,
        },
      });

      return {
        content: [
          {
            type: 'text',
            text: safeJsonStringify(
              {
                status: 'SUCCESS',
                output: boundedOutput,
                logs: fencedLogs.length > 0 ? fencedLogs : undefined,
                executed_mutations_count: 0,
              },
              2
            ),
          },
        ],
      };
    } catch (err: any) {
      return formatMcpError(err, {
        toolName: 'moodle_execute_script',
      });
    } finally {
      if (hardTimer) {
        clearTimeout(hardTimer);
      }
      const remainingWorker = worker as Worker | null;
      if (remainingWorker) {
        releaseQuickJsWorker(remainingWorker, workerHealthy);
      }
    }
  },
};
