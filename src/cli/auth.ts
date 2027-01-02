import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export interface AuthConfig {
  url: string;
  token: string;
  username?: string;
  userId?: number;
  sitename?: string;
  savedAt?: string;
}

const CONFIG_DIR_NAME = '.moodle';
const CONFIG_FILE_NAME = 'auth.json';

/**
 * Returns the path to the user's .moodle config directory.
 */
export function getMoodleConfigDir(): string {
  return path.join(os.homedir(), CONFIG_DIR_NAME);
}

/**
 * Returns the path to ~/.moodle/auth.json.
 */
export function getMoodleAuthFilePath(): string {
  return path.join(getMoodleConfigDir(), CONFIG_FILE_NAME);
}

let cachedWindowsPrincipal: string | null | undefined = undefined;

/**
 * Resolves and caches the current Windows user's SID (e.g. "*S-1-5-21-...") or DOMAIN\User fallback
 * so icacls permissions work reliably without spawning whoami on every call.
 */
export function resolveWindowsOwnerPrincipal(): string | null {
  if (process.platform !== 'win32') return null;
  if (cachedWindowsPrincipal !== undefined) return cachedWindowsPrincipal;

  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    // Format: "DOMAIN\user","S-1-5-21-..."
    const match = out.match(/"(S-\d-[0-9-]+)"/i);
    if (match) {
      cachedWindowsPrincipal = `*${match[1]}`;
      return cachedWindowsPrincipal;
    }
  } catch {
    // fallback below
  }

  const username = os.userInfo().username || process.env.USERNAME;
  if (!username) {
    cachedWindowsPrincipal = null;
    return null;
  }
  const domain = process.env.USERDOMAIN;
  cachedWindowsPrincipal = domain ? `${domain}\\${username}` : username;
  return cachedWindowsPrincipal;
}

/**
 * Saves auth configuration with secure file permissions (0600 on POSIX, owner-SID Full Control on Windows).
 * Uses Full Control (F) rather than (R,W) so credential rotation and logout unlink succeed without EPERM.
 */
export function saveAuthConfig(config: AuthConfig): void {
  const dir = getMoodleConfigDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const filePath = getMoodleAuthFilePath();
  const payload = JSON.stringify(
    {
      ...config,
      savedAt: new Date().toISOString(),
    },
    null,
    2
  );

  fs.writeFileSync(filePath, payload, { mode: 0o600 });

  if (process.platform === 'win32') {
    const principal = resolveWindowsOwnerPrincipal();
    if (!principal) {
      throw new Error('Could not resolve Windows user principal to secure ~/.moodle/auth.json.');
    }
    try {
      execFileSync(
        'icacls',
        [filePath, '/inheritance:r', '/grant:r', `${principal}:(F)`],
        { stdio: 'pipe', windowsHide: true }
      );
    } catch (err: any) {
      throw new Error(
        `Failed to lock down Windows ACL permissions on ${filePath}: ${err?.message || String(err)}`
      );
    }
  } else {
    fs.chmodSync(filePath, 0o600);
  }
}

/**
 * Deletes the stored ~/.moodle/auth.json credentials file (used for logout / rotation).
 */
export function deleteAuthConfig(): boolean {
  const filePath = getMoodleAuthFilePath();
  if (!fs.existsSync(filePath)) {
    return false;
  }
  fs.unlinkSync(filePath);
  return true;
}

/**
 * Loads auth configuration from ~/.moodle/auth.json if present.
 */
export function loadAuthConfig(): AuthConfig | null {
  const filePath = getMoodleAuthFilePath();
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.url === 'string' && typeof parsed.token === 'string') {
      return parsed as AuthConfig;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves effective auth configuration with priority:
 * 1. CLI explicit overrides (url/token passed via flags)
 * 2. Environment variables (MOODLE_URL, MOODLE_TOKEN)
 * 3. ~/.moodle/auth.json local credentials file
 */
export function getEffectiveAuthConfig(overrides?: { url?: string; token?: string }): AuthConfig | null {
  const url = overrides?.url || process.env.MOODLE_URL;
  const token = overrides?.token || process.env.MOODLE_TOKEN;

  if (url && token) {
    return {
      url: url.replace(/\/+$/, ''),
      token,
      username: process.env.MOODLE_USERNAME,
    };
  }

  const saved = loadAuthConfig();
  if (saved) {
    const overrideUrl = (overrides?.url || process.env.MOODLE_URL)?.replace(/\/+$/, '');
    const overrideToken = overrides?.token || process.env.MOODLE_TOKEN;
    const savedUrl = saved.url.replace(/\/+$/, '');
    // Never pair a saved production token with a different overridden URL
    if (overrideUrl && overrideUrl !== savedUrl) {
      if (!overrideToken) {
        return null;
      }
      return {
        url: overrideUrl,
        token: overrideToken,
        username: process.env.MOODLE_USERNAME,
      };
    }
    return {
      ...saved,
      url: overrideUrl || saved.url,
      token: overrideToken || saved.token,
    };
  }

  return null;
}

/**
 * Best-effort helper retained for backwards compatibility.
 * Note: JavaScript strings are immutable in V8; use Buffer directly for sensitive material (see token-exchange.ts).
 * @deprecated Use Buffer directly and fill(0) in finally blocks.
 */
export function zeroizeString(str: string): void {
  try {
    const buf = Buffer.from(str);
    buf.fill(0);
  } catch {
    // Ignore in non-buffer environments
  }
}
