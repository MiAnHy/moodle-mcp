import crypto from 'node:crypto';
import { z } from 'zod';
import { McpToolResult, ToolExecutionContext } from './types.js';
import { AuditLogger } from '../security/audit-logger.js';
import { sha256Hex, stableStringify, timingSafeHexEqual } from '../security/canonical-json.js';

export interface MutationPreview {
  action: string;
  [key: string]: unknown;
}

export interface MutationParams {
  dry_run?: boolean;
  confirm?: boolean;
  confirmation_token?: string;
  [key: string]: unknown;
}

export interface MutationGuardOptions {
  toolName?: string;
  riskTier?: string;
  context?: ToolExecutionContext;
}

interface PendingConfirmationEntry {
  jti: string;
  toolName: string;
  sessionBinding: string;
  digest: string;
  exp: number;
}

interface SealedConfirmationPayload {
  tool: string;
  action: string;
  digest: string;
  sessionBinding: string;
  jti: string;
  exp: number;
}

const CONFIRMATION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_TOKENS = 500;
const MAX_TOKENS_PER_SESSION = 25;

const ephemeralHmacSecret = crypto.randomBytes(32);
const pendingConfirmationTokens = new Map<string, PendingConfirmationEntry>();

/**
 * Shared Zod schema fields for all Two-Phase Mutation tools.
 */
export const mutationSchemaFields = {
  dry_run: z
    .boolean()
    .optional()
    .default(true)
    .describe('If true (default), returns a preview and confirmation_token without modifying Moodle.'),
  confirm: z
    .boolean()
    .optional()
    .default(false)
    .describe('Must be explicitly true alongside dry_run: false and confirmation_token to commit.'),
  confirmation_token: z
    .string()
    .optional()
    .describe('Single-use HMAC token returned by the dry_run preview for these exact parameters.'),
};

function getConfirmationSecret(): string | Buffer {
  const configured = process.env.MOODLE_CONFIRMATION_SECRET?.trim();
  return configured && configured.length >= 16 ? configured : ephemeralHmacSecret;
}

function hmacSha256Hex(payloadB64: string): string {
  return crypto.createHmac('sha256', getConfirmationSecret()).update(payloadB64, 'utf8').digest('hex');
}

function buildRequestDigest(toolName: string, action: string, params: MutationParams): string {
  const domainParams: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (key === 'dry_run' || key === 'confirm' || key === 'confirmation_token') {
      continue;
    }
    domainParams[key] = value;
  }
  return sha256Hex(stableStringify({ toolName, action, params: domainParams }));
}

function getSessionBinding(context?: ToolExecutionContext): string {
  return sha256Hex(context?.token ? `token:${context.token}` : 'stdio-default');
}

function prunePendingTokens(now: number, sessionBinding: string): void {
  for (const [jti, entry] of pendingConfirmationTokens.entries()) {
    if (entry.exp <= now) {
      pendingConfirmationTokens.delete(jti);
    }
  }

  const sessionIds: string[] = [];
  for (const [jti, entry] of pendingConfirmationTokens.entries()) {
    if (entry.sessionBinding === sessionBinding) {
      sessionIds.push(jti);
    }
  }
  while (sessionIds.length >= MAX_TOKENS_PER_SESSION) {
    const oldest = sessionIds.shift();
    if (oldest) pendingConfirmationTokens.delete(oldest);
  }

  while (pendingConfirmationTokens.size >= MAX_PENDING_TOKENS) {
    const oldestKey = pendingConfirmationTokens.keys().next().value;
    if (!oldestKey) break;
    pendingConfirmationTokens.delete(oldestKey);
  }
}

function mintConfirmationToken(
  toolName: string,
  action: string,
  params: MutationParams,
  context?: ToolExecutionContext
): { token: string; exp: number } {
  const now = Date.now();
  const exp = now + CONFIRMATION_TTL_MS;
  const jti = crypto.randomUUID();
  const sessionBinding = getSessionBinding(context);
  const digest = buildRequestDigest(toolName, action, params);

  prunePendingTokens(now, sessionBinding);

  const payload: SealedConfirmationPayload = {
    tool: toolName,
    action,
    digest,
    sessionBinding,
    jti,
    exp,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSha256Hex(payloadB64);

  pendingConfirmationTokens.set(jti, {
    jti,
    toolName,
    sessionBinding,
    digest,
    exp,
  });

  return { token: `${payloadB64}.${sig}`, exp };
}

function verifyAndConsumeConfirmationToken(
  token: string | undefined,
  toolName: string,
  action: string,
  params: MutationParams,
  context?: ToolExecutionContext
): { valid: true } | { valid: false; code: string; reason: string } {
  if (!token || typeof token !== 'string') {
    return {
      valid: false,
      code: 'CONFIRMATION_TOKEN_REQUIRED',
      reason: 'Missing confirmation_token. Run with dry_run: true first to obtain a sealed preview token.',
    };
  }

  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      valid: false,
      code: 'CONFIRMATION_TOKEN_INVALID',
      reason: 'Malformed confirmation_token.',
    };
  }

  const [payloadB64, sig] = parts;
  const expectedSig = hmacSha256Hex(payloadB64);
  if (!timingSafeHexEqual(sig, expectedSig)) {
    return {
      valid: false,
      code: 'CONFIRMATION_TOKEN_INVALID',
      reason: 'Invalid confirmation_token signature.',
    };
  }

  let payload: SealedConfirmationPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as SealedConfirmationPayload;
  } catch {
    return {
      valid: false,
      code: 'CONFIRMATION_TOKEN_INVALID',
      reason: 'Unparseable confirmation_token payload.',
    };
  }

  if (!payload || typeof payload.jti !== 'string' || typeof payload.exp !== 'number') {
    return {
      valid: false,
      code: 'CONFIRMATION_TOKEN_INVALID',
      reason: 'Incomplete confirmation_token payload.',
    };
  }

  if (payload.exp <= Date.now()) {
    pendingConfirmationTokens.delete(payload.jti);
    return {
      valid: false,
      code: 'CONFIRMATION_TOKEN_EXPIRED',
      reason: 'confirmation_token has expired. Re-run with dry_run: true to generate a fresh preview.',
    };
  }

  if (payload.tool !== toolName || payload.action !== action) {
    return {
      valid: false,
      code: 'CONFIRMATION_TOOL_MISMATCH',
      reason: 'confirmation_token does not match this tool or action.',
    };
  }

  const currentSessionBinding = getSessionBinding(context);
  if (!timingSafeHexEqual(payload.sessionBinding, currentSessionBinding)) {
    return {
      valid: false,
      code: 'CONFIRMATION_SESSION_MISMATCH',
      reason: 'confirmation_token belongs to a different session or credential.',
    };
  }

  const currentDigest = buildRequestDigest(toolName, action, params);
  if (!timingSafeHexEqual(payload.digest, currentDigest)) {
    return {
      valid: false,
      code: 'CONFIRMATION_PARAMS_MISMATCH',
      reason: 'Parameters do not match the dry_run preview sealed by confirmation_token.',
    };
  }

  const pending = pendingConfirmationTokens.get(payload.jti);
  if (
    !pending ||
    pending.exp <= Date.now() ||
    !timingSafeHexEqual(pending.sessionBinding, currentSessionBinding) ||
    !timingSafeHexEqual(pending.digest, currentDigest)
  ) {
    return {
      valid: false,
      code: 'CONFIRMATION_TOKEN_CONSUMED',
      reason: 'confirmation_token has already been used or is no longer active.',
    };
  }

  // Consume single-use token only after every binding and signature check succeeds
  pendingConfirmationTokens.delete(payload.jti);
  return { valid: true };
}

/**
 * Higher-order guard for state-altering MCP tools.
 * Enforces Two-Phase Mutation (ADR-0004) with HMAC-sealed single-use confirmation tokens
 * and writes to the append-only audit ledger:
 * - If dry_run is not false OR confirm is not true, executes buildPreview() and returns a
 *   standardized preview response with a single-use HMAC confirmation_token.
 * - Only when dry_run is false, confirm is true, AND confirmation_token validates against
 *   tool, action, canonicalized parameters, and session binding does it execute executeWrite().
 */
export async function executeMutatingTool<T>(
  params: MutationParams,
  buildPreview: () => MutationPreview | Promise<MutationPreview>,
  executeWrite: () => Promise<T>,
  options?: MutationGuardOptions
): Promise<McpToolResult> {
  const auditLogger = AuditLogger.getInstance();
  const startTime = Date.now();
  const previewData = await buildPreview();
  const { action, ...rest } = previewData;
  const effectiveToolName = options?.toolName || action || 'mutation_tool';

  if (params.dry_run !== false || !params.confirm) {
    const { token: confirmationToken, exp } = mintConfirmationToken(
      effectiveToolName,
      action,
      params,
      options?.context
    );

    await auditLogger.log({
      tool: effectiveToolName,
      function: action,
      riskTier: options?.riskTier || 'Tier 2 (Academic Mutation)',
      user: options?.context?.userId ? { id: options.context.userId } : undefined,
      phase: 'DRY_RUN_PREVIEW',
      status: 'PENDING_HUMAN_CONFIRMATION',
      durationMs: Date.now() - startTime,
      sanitizedParams: rest,
      details: { dry_run: params.dry_run, confirm: params.confirm },
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              preview: true,
              action,
              ...rest,
              confirmation_token: confirmationToken,
              expires_at: new Date(exp).toISOString(),
              status: 'PENDING_HUMAN_CONFIRMATION',
              message:
                'DRY RUN PREVIEW: To commit this exact change to Moodle, ask the user for confirmation and re-invoke with dry_run: false, confirm: true, and confirmation_token.',
            },
            null,
            2
          ),
        },
      ],
    };
  }

  const verification = verifyAndConsumeConfirmationToken(
    params.confirmation_token,
    effectiveToolName,
    action,
    params,
    options?.context
  );

  if (!verification.valid) {
    await auditLogger.log({
      tool: effectiveToolName,
      function: action,
      riskTier: options?.riskTier || 'Tier 2 (Academic Mutation)',
      user: options?.context?.userId ? { id: options.context.userId } : undefined,
      phase: 'WRITE_COMMIT',
      status: 'ERROR',
      durationMs: Date.now() - startTime,
      sanitizedParams: rest,
      error: `${verification.code}: ${verification.reason}`,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              error: verification.reason,
              code: verification.code,
              status: 'CONFIRMATION_REQUIRED',
              action,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  if (process.env.MOODLE_READ_ONLY === 'true') {
    await auditLogger.log({
      tool: effectiveToolName,
      function: action,
      riskTier: options?.riskTier || 'Tier 2 (Academic Mutation)',
      user: options?.context?.userId ? { id: options.context.userId } : undefined,
      phase: 'WRITE_COMMIT',
      status: 'ERROR',
      durationMs: Date.now() - startTime,
      sanitizedParams: rest,
      error: 'READ_ONLY_MODE: Write blocked because MOODLE_READ_ONLY=true.',
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              error: 'Write operations are disabled because MOODLE_READ_ONLY=true.',
              code: 'READ_ONLY_MODE',
              status: 'BLOCKED',
              action,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  try {
    await auditLogger.log({
      tool: effectiveToolName,
      function: action,
      riskTier: options?.riskTier || 'Tier 2 (Academic Mutation)',
      user: options?.context?.userId ? { id: options.context.userId } : undefined,
      phase: 'WRITE_INTENT',
      status: 'PENDING_HUMAN_CONFIRMATION',
      durationMs: Date.now() - startTime,
      sanitizedParams: rest,
    });

    const result = await executeWrite();

    await auditLogger.log({
      tool: effectiveToolName,
      function: action,
      riskTier: options?.riskTier || 'Tier 2 (Academic Mutation)',
      user: options?.context?.userId ? { id: options.context.userId } : undefined,
      phase: 'WRITE_COMMIT',
      status: 'SUCCESS',
      durationMs: Date.now() - startTime,
      sanitizedParams: rest,
    });

    return {
      content: [
        {
          type: 'text',
          text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (err: any) {
    await auditLogger.log({
      tool: effectiveToolName,
      function: action,
      riskTier: options?.riskTier || 'Tier 2 (Academic Mutation)',
      user: options?.context?.userId ? { id: options.context.userId } : undefined,
      phase: 'WRITE_COMMIT',
      status: 'ERROR',
      durationMs: Date.now() - startTime,
      error: err?.message || String(err),
    });
    throw err;
  }
}
