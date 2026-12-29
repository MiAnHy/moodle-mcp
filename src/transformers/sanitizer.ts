/**
 * Indirect Prompt Injection Defense & PII Stripping
 */

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'salt',
  'secret',
  'auth',
  'sesskey',
  'token',
  'wstoken',
  'privatetoken',
  'userprivateaccesskey',
  'authorization',
  'cookie',
  'quizpassword',
  'preflightdata',
  'lastip',
  'firstaccess',
  'lastaccess',
  'lastlogin',
  'currentlogin',
  'preferences',
  'apikey',
  'accesstoken',
  'sessionid',
  'cookiekey',
  'authtoken',
  'bearertoken',
  'idnumber',
  'phone1',
  'phone2',
  'address',
]);

/**
 * Scrubs credential patterns (wstoken=..., Bearer ...) from arbitrary log/error strings.
 */
export function scrubSecretStrings(text: string): string {
  if (!text || typeof text !== 'string') return text;
  return text
    .replace(/(wstoken=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/("?(?:token|wstoken|privatetoken|password|secret|authorization)"?\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2');
}

/**
 * Encloses untrusted user content (submissions, forum posts, comments, titles)
 * in <user_content untrusted="true"> tags while escaping attempts to break out of the fence.
 */
export function sanitizeUntrustedContent(content?: string | null): string {
  if (!content || typeof content !== 'string') {
    return '<user_content untrusted="true">\n\n</user_content>';
  }

  // 1. Neutralize closing tag breakout attempts (including Turndown-escaped \_): </user_content...> -> &lt;/user_content...&gt;
  let sanitized = content.replace(
    /<\s*\/\s*user(?:\\)?_content(\s*[^>]*)?>/gi,
    (_match, group1) => {
      const attr = (group1 || '').trim();
      return attr ? `&lt;/user_content ${attr}&gt;` : '&lt;/user_content&gt;';
    }
  );

  // 2. Neutralize opening tag spoofing attempts: <user_content...> -> &lt;user_content...&gt;
  sanitized = sanitized.replace(
    /<\s*user(?:\\)?_content(\s*[^>]*)?>/gi,
    (_match, group1) => {
      return `&lt;user_content${group1 || ''}&gt;`;
    }
  );

  return `<user_content untrusted="true">\n${sanitized.trim()}\n</user_content>`;
}

/**
 * Recursively strips sensitive fields (passwords, hashes, salts, session tokens, IPs)
 * from Moodle API responses before exposing them to agent contexts.
 */
const MAX_SANITIZE_DEPTH = 64;

/**
 * Recursively strips any keys matching known Moodle sensitive field names
 * from Moodle API responses before exposing them to agent contexts.
 */
export function stripSensitiveFields<T = any>(
  data: T,
  seen = new WeakSet<object>(),
  depth = 0
): T {
  if (data === null || data === undefined) {
    return data;
  }

  if (typeof data === 'object') {
    if (depth >= MAX_SANITIZE_DEPTH) {
      return '[MaxDepth]' as unknown as T;
    }
    if (seen.has(data as object)) {
      return data;
    }
    seen.add(data as object);
  }

  if (Array.isArray(data)) {
    return data.map((item) => stripSensitiveFields(item, seen, depth + 1)) as unknown as T;
  }

  if (typeof data === 'object') {
    const cleaned: Record<string, any> = {};
    for (const [key, value] of Object.entries(data)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) {
        continue;
      }
      cleaned[key] = stripSensitiveFields(value, seen, depth + 1);
    }
    return cleaned as T;
  }

  return data;
}
