import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMoodleServer, MoodleServerOptions } from '../server.js';
import { MoodleRestClient } from '../moodle/client.js';
import { MoodleClient } from '../types/moodle.js';
import { RoleProfile } from '../tools/types.js';
import { validateUrl } from '../security/ssrf.js';
import { sha256Hex, timingSafeHexEqual } from '../security/canonical-json.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface SseSession {
  sessionId: string;
  transport: SSEServerTransport;
  server: Server;
  tokenHash?: string;
  createdAt: Date;
  lastActiveAt: Date;
}

export interface StreamableSession {
  sessionId: string;
  transport: StreamableHTTPServerTransport;
  server: Server;
  tokenHash?: string;
  createdAt: Date;
  lastActiveAt: Date;
}

export interface SseEngineOptions {
  profile?: RoleProfile;
  host?: string;
  defaultUrl?: string;
  defaultToken?: string;
  allowDefaultToken?: boolean; // Explicit opt-in for unauthenticated defaultToken fallback on loopback binds only
  trustProxy?: boolean; // Explicit opt-in to trust X-Forwarded-For (req.ip) behind a trusted reverse proxy
  enableCodeMode?: boolean; // Explicit opt-in to enable Code Mode tools on teacher profile
  idleTimeoutMs?: number; // 0 to disable periodic sweep, default 30 min
  maxSessions?: number; // Maximum concurrent sessions, default 100
  rateLimitMax?: number; // Requests per window on /messages & /mcp (0 to disable, default 60)
  rateLimitWindowMs?: number; // Sliding window ms (default 60_000)
  stateless?: boolean; // Stateless /mcp mode (no Mcp-Session-Id required per request)
  allowedHosts?: string[]; // Permitted HTTP Host header hostnames
  allowedOrigins?: string[]; // Permitted exact Origin strings (scheme + hostname)
  moodleAllowedHosts?: string[]; // Permitted x-moodle-url host:port targets
  createClient?: (baseUrl: string, defaultToken?: string) => MoodleClient;
  createServer?: (options: MoodleServerOptions) => Server;
}

export interface SseEngine {
  app: express.Express;
  getActiveSessionCount: () => number;
  getActiveSessions: () => Map<string, SseSession>;
  closeAllSessions: () => Promise<void>;
  pruneIdleSessions: () => number;
  destroy: () => void;
}

function extractBearerToken(authHeader?: string): string | undefined {
  if (!authHeader || typeof authHeader !== 'string') return undefined;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : undefined;
}

function parseHostnameFromHostHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endIdx = trimmed.indexOf(']');
    return endIdx > 0 ? trimmed.slice(1, endIdx) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

/**
 * Creates a hardened, multi-tenant Server-Sent Events (SSE) HTTP transport engine.
 */
export function createSseEngine(options: SseEngineOptions = {}): SseEngine {
  const profile = options.profile || 'all';
  const bindHost = (options.host || '127.0.0.1').toLowerCase();
  const defaultUrl = options.defaultUrl || 'http://localhost/moodle';
  const defaultToken = options.defaultToken;
  const idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000; // 30 minutes
  const maxSessions = options.maxSessions ?? 100;
  const rateLimitMax = options.rateLimitMax ?? 60;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 60_000;
  const stateless = options.stateless ?? false;

  const isLoopbackBind =
    bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1';

  const allowDefaultToken = options.allowDefaultToken ?? false;
  const trustProxy = options.trustProxy ?? false;
  const enableCodeMode = options.enableCodeMode ?? process.env.MOODLE_ENABLE_CODE_MODE === 'true';

  if (defaultToken && !isLoopbackBind) {
    throw new Error(
      'Refusing to configure defaultToken on a non-loopback HTTP/SSE bind. Require per-request Authorization: Bearer <token> headers.'
    );
  }

  const permittedHttpHosts = new Set(
    (options.allowedHosts || ['127.0.0.1', 'localhost', '::1']).map((h) => h.toLowerCase())
  );

  const permittedOrigins = new Set(
    (
      options.allowedOrigins || [
        'http://localhost',
        'https://localhost',
        'http://127.0.0.1',
        'https://127.0.0.1',
      ]
    ).map((o) => o.toLowerCase())
  );

  const defaultMoodleParsed = (() => {
    try {
      return new URL(defaultUrl);
    } catch {
      return new URL('http://localhost/moodle');
    }
  })();

  const envAllowedMoodleHosts = (process.env.MOODLE_ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const moodleAllowedHosts = options.moodleAllowedHosts
    ? options.moodleAllowedHosts.map((h) => h.toLowerCase())
    : envAllowedMoodleHosts.length > 0
    ? envAllowedMoodleHosts
    : [defaultMoodleParsed.host.toLowerCase()];

  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) {
    app.set('trust proxy', 1);
  }
  app.use(express.json({ limit: '64kb' }));

  // Host header validation (defends against DNS rebinding on localhost)
  app.use((req, res, next) => {
    const rawHost = req.headers.host;
    if (rawHost) {
      const hostName = parseHostnameFromHostHeader(rawHost);
      if (isLoopbackBind && !permittedHttpHosts.has(hostName)) {
        res.status(403).json({ error: 'Forbidden: untrusted Host header' });
        return;
      }
    }
    next();
  });

  // Strict exact Origin enforcement (returns 403 on disallowed Origin headers)
  app.use((req, res, next) => {
    const rawOrigin = req.headers.origin;
    if (typeof rawOrigin === 'string' && rawOrigin.length > 0) {
      let originKey = '';
      try {
        const parsedOrigin = new URL(rawOrigin);
        originKey = `${parsedOrigin.protocol}//${parsedOrigin.hostname}`.toLowerCase();
      } catch {
        res.status(403).json({ error: 'Forbidden: malformed Origin header' });
        return;
      }

      const isAllowedOrigin =
        permittedOrigins.has(originKey) ||
        originKey.startsWith('vscode-webview://') ||
        originKey.startsWith('app://');

      if (!isAllowedOrigin) {
        res.status(403).json({ error: 'Forbidden: Origin not allowed' });
        return;
      }

      res.setHeader('Access-Control-Allow-Origin', rawOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Moodle-Url, Mcp-Session-Id');
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  // Security headers for static cockpit assets & health endpoint (leaves MCP transport endpoints untouched)
  app.use((req, res, next) => {
    if (req.path !== '/sse' && req.path !== '/messages' && req.path !== '/mcp') {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    next();
  });

  // Static web interface serving (ScrollCraft cockpit UI)
  const candidateWebDirs = [
    path.resolve(process.cwd(), 'web'),
    path.resolve(__dirname, '../../web'),
    path.resolve(__dirname, '../web'),
  ];
  for (const dir of candidateWebDirs) {
    if (fs.existsSync(dir) && fs.existsSync(path.join(dir, 'index.html'))) {
      app.use(express.static(dir, { redirect: true }));
      break;
    }
  }

  const activeSessions = new Map<string, SseSession>();
  const statelessUserIdCache = new Map<string, { userId: number; expiresAt: number }>();
  const USER_ID_CACHE_TTL_MS = 5 * 60 * 1000;
  const MAX_USER_ID_CACHE_ENTRIES = 500;
  const activeStreamableSessions = new Map<string, StreamableSession>();
  const rateLimitBuckets = new Map<string, number[]>();
  const MAX_RATE_LIMIT_BUCKETS = 2000;

  const getClientIp = (req: express.Request): string => {
    if (trustProxy && req.ip) return req.ip;
    return req.socket?.remoteAddress || req.ip || 'local';
  };

  const enforceRateLimit = (bucketKey: string, res: express.Response): boolean => {
    if (rateLimitMax <= 0 || rateLimitWindowMs <= 0) return true;
    const now = Date.now();
    const cutoff = now - rateLimitWindowMs;

    if (rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
      for (const [k, stamps] of rateLimitBuckets.entries()) {
        if (stamps.length === 0 || stamps[stamps.length - 1] <= cutoff) {
          rateLimitBuckets.delete(k);
        }
      }
      while (rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        const oldestKey = rateLimitBuckets.keys().next().value;
        if (!oldestKey) break;
        rateLimitBuckets.delete(oldestKey);
      }
    }

    const timestamps = (rateLimitBuckets.get(bucketKey) || []).filter((ts) => ts > cutoff);
    if (timestamps.length >= rateLimitMax) {
      const oldestInWindow = timestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestInWindow + rateLimitWindowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: 'Too many requests: session rate limit exceeded.',
        retryAfterSeconds,
      });
      rateLimitBuckets.set(bucketKey, timestamps);
      return false;
    }

    timestamps.push(now);
    rateLimitBuckets.set(bucketKey, timestamps);
    return true;
  };

  const totalActiveSessions = (): number => activeSessions.size + activeStreamableSessions.size;

  const resolveSessionMoodleConfig = (
    req: express.Request,
    res: express.Response
  ): { moodleUrl: string; callerToken?: string; effectiveToken: string } | null => {
    // Never accept tokens or URLs via query parameters (req.query.token / req.query.url are strictly ignored)
    const callerToken = extractBearerToken(req.headers.authorization);
    const rawHeaderUrl = req.headers['x-moodle-url'];
    let moodleUrl = defaultUrl;
    let isCustomMoodleUrl = false;

    if (typeof rawHeaderUrl === 'string' && rawHeaderUrl.trim().length > 0) {
      const candidate = rawHeaderUrl.trim();
      if (/[\r\n\0]/.test(candidate)) {
        res.status(400).json({ error: 'Invalid Moodle URL: control characters detected' });
        return null;
      }

      let parsedCandidate: URL;
      try {
        parsedCandidate = new URL(candidate);
      } catch {
        res.status(400).json({ error: 'Invalid x-moodle-url format' });
        return null;
      }

      const candidateHost = parsedCandidate.host.toLowerCase();
      const allowAll = moodleAllowedHosts.includes('*');
      if (!allowAll && !moodleAllowedHosts.includes(candidateHost)) {
        res.status(403).json({ error: 'Forbidden: x-moodle-url host is not in MOODLE_ALLOWED_HOSTS' });
        return null;
      }

      const ssrfCheck = validateUrl(candidate);
      if (!ssrfCheck.valid) {
        res.status(403).json({ error: ssrfCheck.reason || 'Forbidden: x-moodle-url blocked by SSRF policy' });
        return null;
      }

      moodleUrl = candidate;
      isCustomMoodleUrl = candidateHost !== defaultMoodleParsed.host.toLowerCase();
    }

    // Fail closed by default: only allow defaultToken fallback on loopback binds when explicitly opted in,
    // and NEVER forward operator's defaultToken to a custom x-moodle-url host.
    const canUseDefaultToken = Boolean(defaultToken && isLoopbackBind && allowDefaultToken && !isCustomMoodleUrl);
    const effectiveToken = callerToken || (canUseDefaultToken ? defaultToken : undefined);

    if (!effectiveToken) {
      res.status(401).json({
        error: 'Unauthorized: Authorization: Bearer <token> header is required.',
      });
      return null;
    }

    if (/[\r\n\0]/.test(effectiveToken)) {
      res.status(400).json({ error: 'Invalid authentication token: control characters detected' });
      return null;
    }

    return { moodleUrl, callerToken, effectiveToken };
  };

  // Prune idle sessions
  const pruneIdleSessions = (): number => {
    if (idleTimeoutMs <= 0) return 0;
    const now = Date.now();
    let pruned = 0;
    for (const [sessionId, session] of activeSessions.entries()) {
      if (now - session.lastActiveAt.getTime() > idleTimeoutMs) {
        try {
          session.transport.close?.();
        } catch {
          // ignore
        }
        try {
          session.server?.close?.();
        } catch {
          // ignore
        }
        activeSessions.delete(sessionId);
        pruned++;
      }
    }
    for (const [sessionId, session] of activeStreamableSessions.entries()) {
      if (now - session.lastActiveAt.getTime() > idleTimeoutMs) {
        try {
          session.transport.close?.();
        } catch {
          // ignore
        }
        try {
          session.server?.close?.();
        } catch {
          // ignore
        }
        activeStreamableSessions.delete(sessionId);
        pruned++;
      }
    }
    return pruned;
  };

  let sweepTimer: NodeJS.Timeout | null = null;
  if (idleTimeoutMs > 0) {
    sweepTimer = setInterval(pruneIdleSessions, Math.min(idleTimeoutMs, 5 * 60 * 1000));
    sweepTimer.unref();
  }

  // Health check endpoint
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      server: 'moodle-mcp',
      profile,
      activeSessions: totalActiveSessions(),
      timestamp: new Date().toISOString(),
    });
  });

  // SSE stream endpoint
  app.get('/sse', async (req, res) => {
    if (totalActiveSessions() >= maxSessions) {
      res.status(503).json({ error: 'Server busy: maximum active sessions reached' });
      return;
    }

    if (!enforceRateLimit(`ip:${getClientIp(req)}`, res)) return;

    const resolved = resolveSessionMoodleConfig(req, res);
    if (!resolved) return;

    const { moodleUrl, callerToken, effectiveToken } = resolved;

    const sessionClient = options.createClient
      ? options.createClient(moodleUrl, effectiveToken)
      : new MoodleRestClient({ baseUrl: moodleUrl, defaultToken: effectiveToken });

    const transport = new SSEServerTransport('/messages', res);
    const server = options.createServer
      ? options.createServer({ profile, client: sessionClient, token: effectiveToken, enableCodeMode })
      : createMoodleServer({ profile, client: sessionClient, token: effectiveToken, enableCodeMode });

    const sessionId = transport.sessionId;
    const session: SseSession = {
      sessionId,
      transport,
      server,
      tokenHash: callerToken ? sha256Hex(callerToken) : undefined,
      createdAt: new Date(),
      lastActiveAt: new Date(),
    };

    activeSessions.set(sessionId, session);

    transport.onclose = () => {
      activeSessions.delete(sessionId);
    };

    await server.connect(transport);
  });

  // Incoming POST messages for SSE sessions
  app.post('/messages', async (req, res) => {
    const sessionId = req.query.sessionId as string;
    if (!sessionId) {
      res.status(400).json({ error: 'Missing sessionId query parameter' });
      return;
    }

    const incomingToken = extractBearerToken(req.headers.authorization);
    const session = activeSessions.get(sessionId);

    // Require Bearer auth before revealing whether sessionId exists (prevents 404 vs 401 oracle).
    // Only allow unauthenticated requests when an existing session explicitly has no tokenHash.
    if (!session) {
      if (!incomingToken) {
        res.status(401).json({ error: 'Unauthorized: invalid or missing session Bearer token' });
        return;
      }
      res.status(404).json({ error: `Session not found: ${sessionId}` });
      return;
    }

    // Verify caller possesses the session's bearer token (unless session uses server defaultToken without bearer)
    if (session.tokenHash) {
      if (!incomingToken || !timingSafeHexEqual(sha256Hex(incomingToken), session.tokenHash)) {
        res.status(401).json({ error: 'Unauthorized: invalid or missing session Bearer token' });
        return;
      }
    }

    if (!enforceRateLimit(`sse:${sessionId}`, res)) return;

    session.lastActiveAt = new Date();
    await session.transport.handlePostMessage(req, res, req.body);
  });

  // Streamable HTTP /mcp endpoint (MCP 2025/2026 spec)
  app.all('/mcp', async (req, res) => {
    if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }

    if (stateless) {
      if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed in stateless /mcp mode (use POST)' });
        return;
      }

      if (!enforceRateLimit(`ip:${getClientIp(req)}`, res)) return;

      const resolved = resolveSessionMoodleConfig(req, res);
      if (!resolved) return;

      const { moodleUrl, callerToken, effectiveToken } = resolved;
      const rateKey = callerToken ? `stateless:${sha256Hex(callerToken)}` : `stateless:${getClientIp(req)}`;
      if (!enforceRateLimit(rateKey, res)) return;

      const sessionClient = options.createClient
        ? options.createClient(moodleUrl, effectiveToken)
        : new MoodleRestClient({ baseUrl: moodleUrl, defaultToken: effectiveToken });

      // Short-TTL userId cache by moodleUrl + token hash to avoid redundant core_webservice_get_site_info RTTs
      const userIdCacheKey = sha256Hex(`${moodleUrl}:${effectiveToken ?? ''}`);
      const cachedEntry = statelessUserIdCache.get(userIdCacheKey);
      const cachedUserId =
        cachedEntry && cachedEntry.expiresAt > Date.now() ? cachedEntry.userId : undefined;
      if (cachedEntry && cachedUserId === undefined) {
        statelessUserIdCache.delete(userIdCacheKey);
      }

      if (cachedUserId === undefined && typeof sessionClient.callFunction === 'function') {
        const origCallFunction = sessionClient.callFunction.bind(sessionClient);
        sessionClient.callFunction = async (wsfn: string, params?: any, tok?: string) => {
          const result = await origCallFunction(wsfn, params, tok);
          if (wsfn === 'core_webservice_get_site_info' && result && typeof result.userid === 'number') {
            if (statelessUserIdCache.size >= MAX_USER_ID_CACHE_ENTRIES) {
              const oldest = statelessUserIdCache.keys().next().value;
              if (oldest !== undefined) statelessUserIdCache.delete(oldest);
            }
            statelessUserIdCache.set(userIdCacheKey, {
              userId: result.userid,
              expiresAt: Date.now() + USER_ID_CACHE_TTL_MS,
            });
          }
          return result;
        };
      }

      const server = options.createServer
        ? options.createServer({ profile, client: sessionClient, token: effectiveToken, userId: cachedUserId, enableCodeMode })
        : createMoodleServer({ profile, client: sessionClient, token: effectiveToken, userId: cachedUserId, enableCodeMode });

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on('close', () => {
        try {
          transport.close?.();
        } catch {
          // ignore
        }
        try {
          server.close?.();
        } catch {
          // ignore
        }
      });

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : undefined;
    const incomingToken = extractBearerToken(req.headers.authorization);

    if (sessionId) {
      const existing = activeStreamableSessions.get(sessionId);
      if (!existing) {
        const canUseDefaultToken = Boolean(defaultToken && isLoopbackBind && allowDefaultToken);
        if (!incomingToken && !canUseDefaultToken) {
          res.status(401).json({ error: 'Unauthorized: invalid or missing session Bearer token' });
          return;
        }
        res.status(404).json({ error: `Session not found: ${sessionId}` });
        return;
      }

      if (existing.tokenHash) {
        if (!incomingToken || !timingSafeHexEqual(sha256Hex(incomingToken), existing.tokenHash)) {
          res.status(401).json({ error: 'Unauthorized: invalid or missing session Bearer token' });
          return;
        }
      }

      if (!enforceRateLimit(`mcp:${sessionId}`, res)) return;

      existing.lastActiveAt = new Date();
      await existing.transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined);
      return;
    }

    // New session initialization requires POST initialize request
    if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: missing Mcp-Session-Id for non-initialize request' },
        id: null,
      });
      return;
    }

    if (totalActiveSessions() >= maxSessions) {
      res.status(503).json({ error: 'Server busy: maximum active sessions reached' });
      return;
    }

    if (!enforceRateLimit(`ip:${getClientIp(req)}`, res)) return;

    const resolved = resolveSessionMoodleConfig(req, res);
    if (!resolved) return;

    const { moodleUrl, callerToken, effectiveToken } = resolved;
    const rateKey = callerToken ? `init:${sha256Hex(callerToken)}` : `init:${getClientIp(req)}`;
    if (!enforceRateLimit(rateKey, res)) return;

    const sessionClient = options.createClient
      ? options.createClient(moodleUrl, effectiveToken)
      : new MoodleRestClient({ baseUrl: moodleUrl, defaultToken: effectiveToken });

    const server = options.createServer
      ? options.createServer({ profile, client: sessionClient, token: effectiveToken, enableCodeMode })
      : createMoodleServer({ profile, client: sessionClient, token: effectiveToken, enableCodeMode });

    const tokenHash = callerToken ? sha256Hex(callerToken) : undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (newSessionId) => {
        activeStreamableSessions.set(newSessionId, {
          sessionId: newSessionId,
          transport,
          server,
          tokenHash,
          createdAt: new Date(),
          lastActiveAt: new Date(),
        });
      },
      onsessionclosed: (closedId) => {
        activeStreamableSessions.delete(closedId);
      },
    });

    transport.onclose = () => {
      if (transport.sessionId) {
        activeStreamableSessions.delete(transport.sessionId);
      }
    };

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const closeAllSessions = async (): Promise<void> => {
    for (const session of activeSessions.values()) {
      try {
        session.transport.close?.();
      } catch {
        // ignore
      }
      try {
        session.server?.close?.();
      } catch {
        // ignore
      }
    }
    for (const session of activeStreamableSessions.values()) {
      try {
        session.transport.close?.();
      } catch {
        // ignore
      }
      try {
        session.server?.close?.();
      } catch {
        // ignore
      }
    }
    activeSessions.clear();
    activeStreamableSessions.clear();
  };

  const destroy = (): void => {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    closeAllSessions();
  };

  return {
    app,
    getActiveSessionCount: () => totalActiveSessions(),
    getActiveSessions: () => activeSessions,
    closeAllSessions,
    pruneIdleSessions,
    destroy,
  };
}
