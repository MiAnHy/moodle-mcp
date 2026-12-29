import net from 'net';
import dns from 'dns';

export interface ValidationResult {
  valid: boolean;
  reason?: string;
}

export interface SecureLookupOptions {
  allowPrivateNetwork?: boolean;
  lookupTimeoutMs?: number;
  cacheTtlMs?: number;
}

const DEFAULT_DNS_CACHE_TTL_MS = 15_000;
const MAX_DNS_CACHE_ENTRIES = 256;

interface DnsCacheEntry {
  address: any;
  family?: number;
  expiresAt: number;
}

const safeDnsCache = new Map<string, DnsCacheEntry>();

/** Clears the post-validation DNS cache (useful for tests). */
export function clearDnsCache(): void {
  safeDnsCache.clear();
}

export type LookupFunction = (
  hostname: string,
  options: any,
  callback: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void
) => void;

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'instance-data',
  '100.100.100.200',
]);

/**
 * Parses IPv4 string into 4 number octets. Returns null if invalid.
 */
function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = parseInt(p, 10);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/**
 * Checks if an IPv4 address is a cloud metadata or link-local address (169.254.0.0/16, 100.100.100.200).
 */
function isCloudMetadataIpv4(octets: number[]): boolean {
  if (octets[0] === 169 && octets[1] === 254) return true;
  if (octets[0] === 100 && octets[1] === 100 && octets[2] === 100 && octets[3] === 200) return true;
  return false;
}

/**
 * Checks if an IPv4 address is loopback (127.0.0.0/8) or "this network" (0.0.0.0/8).
 */
function isLoopbackOrZeroIpv4(octets: number[]): boolean {
  return octets[0] === 127 || octets[0] === 0;
}

/**
 * Checks if an IPv4 address is private under RFC 1918 or CGNAT (100.64.0.0/10).
 */
function isRfc1918OrCgnatIpv4(octets: number[]): boolean {
  // 10.0.0.0/8
  if (octets[0] === 10) return true;
  // 172.16.0.0/12
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  // 192.168.0.0/16
  if (octets[0] === 192 && octets[1] === 168) return true;
  // 100.64.0.0/10 (Carrier-Grade NAT / shared address space)
  if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) return true;
  return false;
}

/**
 * Checks if an IPv6 address is loopback (::1, ::).
 */
function isLoopbackIpv6(cleanIp: string): boolean {
  const norm = cleanIp.toLowerCase();
  return (
    norm === '::1' ||
    norm === '0000:0000:0000:0000:0000:0000:0000:0001' ||
    norm === '::' ||
    norm === '0000:0000:0000:0000:0000:0000:0000:0000'
  );
}

/**
 * Checks if an IPv6 address is link-local (fe80::/10).
 */
function isLinkLocalIpv6(cleanIp: string): boolean {
  const norm = cleanIp.toLowerCase();
  return norm.startsWith('fe8') || norm.startsWith('fe9') || norm.startsWith('fea') || norm.startsWith('feb');
}

/**
 * Checks if an IPv6 address is Unique Local Address (fc00::/7).
 */
function isUniqueLocalIpv6(cleanIp: string): boolean {
  const norm = cleanIp.toLowerCase();
  return norm.startsWith('fc') || norm.startsWith('fd');
}

/**
 * Extracts embedded IPv4 octets from IPv4-mapped (::ffff:...), IPv4-compatible (::w.x.y.z),
 * NAT64 (64:ff9b::/96), or 6to4 (2002::/16) IPv6 addresses.
 */
function extractEmbeddedIpv4(cleanIp: string): number[] | null {
  const norm = cleanIp.toLowerCase().replace(/^\[|\]$/g, '');

  // 1. IPv4-mapped dotted: ::ffff:1.2.3.4 or 0:0:0:0:0:ffff:1.2.3.4
  const dotMapped = norm.match(
    /^(?:(?:::)|(?:0+:){1,5}|(?:::0+:))ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i
  );
  if (dotMapped) return parseIpv4(dotMapped[1]);

  // 2. IPv4-mapped hex: ::ffff:a9fe:a9fe or 0:0:0:0:0:ffff:a9fe:a9fe
  const hexMapped = norm.match(
    /^(?:(?:::)|(?:0+:){1,5}|(?:::0+:))ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i
  );
  if (hexMapped) {
    const h1 = parseInt(hexMapped[1], 16);
    const h2 = parseInt(hexMapped[2], 16);
    if (h1 >= 0 && h1 <= 0xffff && h2 >= 0 && h2 <= 0xffff) {
      return [(h1 >> 8) & 0xff, h1 & 0xff, (h2 >> 8) & 0xff, h2 & 0xff];
    }
  }

  // 3. IPv4-compatible IPv6 dotted or hex: ::127.0.0.1 or ::7f00:1 (Node URL canonicalized)
  const compatDot = norm.match(/^(?:::|(?:0+:){6})(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (compatDot) return parseIpv4(compatDot[1]);
  const compatHex = norm.match(/^(?:::|(?:0+:){6})([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (compatHex) {
    const h1 = parseInt(compatHex[1], 16);
    const h2 = parseInt(compatHex[2], 16);
    return [(h1 >> 8) & 0xff, h1 & 0xff, (h2 >> 8) & 0xff, h2 & 0xff];
  }

  // 4. NAT64: 64:ff9b::a9fe:a9fe or 64:ff9b::169.254.169.254
  const nat64Dot = norm.match(/^64:ff9b::(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (nat64Dot) return parseIpv4(nat64Dot[1]);
  const nat64Hex = norm.match(/^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (nat64Hex) {
    const h1 = parseInt(nat64Hex[1], 16);
    const h2 = parseInt(nat64Hex[2], 16);
    return [(h1 >> 8) & 0xff, h1 & 0xff, (h2 >> 8) & 0xff, h2 & 0xff];
  }

  // 5. 6to4: 2002:a9fe:a9fe::...
  const sixToFour = norm.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/i);
  if (sixToFour) {
    const h1 = parseInt(sixToFour[1], 16);
    const h2 = parseInt(sixToFour[2], 16);
    return [(h1 >> 8) & 0xff, h1 & 0xff, (h2 >> 8) & 0xff, h2 & 0xff];
  }

  return null;
}

/**
 * Checks if an IP is loopback, 0.0.0.0/8, RFC 1918, CGNAT, link-local, or cloud metadata.
 */
export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const ipType = net.isIP(clean);

  if (ipType === 4) {
    const octets = parseIpv4(clean);
    if (!octets) return false;
    return (
      isLoopbackOrZeroIpv4(octets) ||
      isRfc1918OrCgnatIpv4(octets) ||
      isCloudMetadataIpv4(octets)
    );
  }

  if (ipType === 6) {
    const embedded = extractEmbeddedIpv4(clean);
    if (embedded) {
      return (
        isLoopbackOrZeroIpv4(embedded) ||
        isRfc1918OrCgnatIpv4(embedded) ||
        isCloudMetadataIpv4(embedded)
      );
    }
    return isLoopbackIpv6(clean) || isLinkLocalIpv6(clean) || isUniqueLocalIpv6(clean);
  }

  return false;
}

/**
 * Validates a target URL against SSRF vulnerabilities.
 * Enforces protocol checks, loopback/private/CGNAT IP blocking, and metadata service rejection.
 */
export function validateUrl(urlStr: string, allowPrivateNetwork?: boolean): ValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { valid: false, reason: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      reason: `Protocol must be http: or https:, received: ${parsed.protocol}`,
    };
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  // 1. Unconditional rejection of cloud metadata hosts & IPs (NEVER overridable)
  if (CLOUD_METADATA_HOSTS.has(hostname)) {
    return { valid: false, reason: 'Cloud metadata service access prohibited' };
  }

  const ipType = net.isIP(hostname);

  if (ipType === 4) {
    const octets = parseIpv4(hostname);
    if (octets && isCloudMetadataIpv4(octets)) {
      return { valid: false, reason: 'Cloud metadata service access prohibited' };
    }
  }

  if (ipType === 6) {
    const embedded = extractEmbeddedIpv4(hostname);
    if (embedded && isCloudMetadataIpv4(embedded)) {
      return { valid: false, reason: 'Cloud metadata service access prohibited' };
    }
    if (isLinkLocalIpv6(hostname)) {
      return { valid: false, reason: 'Cloud metadata or link-local address prohibited' };
    }
  }

  const privateAllowed =
    allowPrivateNetwork === true || process.env.ALLOW_PRIVATE_NETWORK === 'true';

  if (hostname === 'localhost') {
    if (!privateAllowed) {
      return { valid: false, reason: 'Loopback network address rejected (localhost)' };
    }
    return { valid: true };
  }

  if (ipType === 4) {
    const octets = parseIpv4(hostname);
    if (octets) {
      if (isLoopbackOrZeroIpv4(octets)) {
        if (!privateAllowed) {
          return { valid: false, reason: `Loopback network address rejected: ${hostname}` };
        }
        return { valid: true };
      }

      if (isRfc1918OrCgnatIpv4(octets)) {
        if (!privateAllowed) {
          return { valid: false, reason: `Private RFC 1918/CGNAT network address rejected: ${hostname}` };
        }
        return { valid: true };
      }
    }
  }

  if (ipType === 6) {
    const embedded = extractEmbeddedIpv4(hostname);
    if (embedded) {
      if (isLoopbackOrZeroIpv4(embedded)) {
        if (!privateAllowed) {
          return { valid: false, reason: `Loopback IPv6 address rejected: ${hostname}` };
        }
        return { valid: true };
      }

      if (isRfc1918OrCgnatIpv4(embedded)) {
        if (!privateAllowed) {
          return { valid: false, reason: `Private RFC 1918/CGNAT network address rejected: ${hostname}` };
        }
        return { valid: true };
      }

      return { valid: true };
    }

    if (isLoopbackIpv6(hostname)) {
      if (!privateAllowed) {
        return { valid: false, reason: `Loopback IPv6 address rejected: ${hostname}` };
      }
      return { valid: true };
    }

    if (isUniqueLocalIpv6(hostname)) {
      if (!privateAllowed) {
        return { valid: false, reason: `Private IPv6 address rejected: ${hostname}` };
      }
      return { valid: true };
    }
  }

  return { valid: true };
}

/**
 * Creates a DNS lookup hook for Node http/https requests that intercepts address resolution.
 */
export function createSecureLookup(options: SecureLookupOptions = {}): LookupFunction {
  const privateAllowed =
    options.allowPrivateNetwork === true || process.env.ALLOW_PRIVATE_NETWORK === 'true';
  const timeoutMs = options.lookupTimeoutMs ?? 5000;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DNS_CACHE_TTL_MS;

  return function secureLookup(
    hostname: string,
    opts: any,
    callback: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void
  ) {
    if (typeof opts === 'function') {
      callback = opts;
      opts = {};
    }

    const familyKey = opts?.family ?? 0;
    const allKey = Boolean(opts?.all);
    const cacheKey = `${hostname.toLowerCase()}|${familyKey}|${allKey}|${privateAllowed}`;

    if (cacheTtlMs > 0) {
      const cached = safeDnsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        // Return a shallow copy for array results so callers cannot mutate cached entries
        const clonedAddress = Array.isArray(cached.address)
          ? cached.address.map((item: any) => ({ ...item }))
          : cached.address;
        queueMicrotask(() => callback(null, clonedAddress, cached.family));
        return;
      }
      if (cached) {
        safeDnsCache.delete(cacheKey);
      }
    }

    let isDone = false;
    let timer: NodeJS.Timeout | null = null;

    const done = (err: NodeJS.ErrnoException | null, address: any, family?: number) => {
      if (isDone) return;
      isDone = true;
      if (timer) clearTimeout(timer);
      callback(err, address, family);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const timeoutErr: NodeJS.ErrnoException = new Error(
          `DNS lookup timed out after ${timeoutMs}ms for host: ${hostname}`
        );
        timeoutErr.code = 'ETIMEDOUT';
        done(timeoutErr, null);
      }, timeoutMs);
    }

    dns.lookup(hostname, opts, (err, address, family) => {
      if (err) {
        return done(err, address, family);
      }

      const addressesToCheck: string[] = [];
      if (Array.isArray(address)) {
        for (const item of address) {
          addressesToCheck.push(item.address);
        }
      } else if (typeof address === 'string') {
        addressesToCheck.push(address);
      }

      for (const ip of addressesToCheck) {
        const clean = ip.replace(/^\[|\]$/g, '');
        const ipType = net.isIP(clean);

        if (ipType === 4) {
          const octets = parseIpv4(clean);
          if (octets && isCloudMetadataIpv4(octets)) {
            const ssrfErr: NodeJS.ErrnoException = new Error(
              `DNS resolution to cloud metadata address blocked: ${ip}`
            );
            ssrfErr.code = 'ENOTFOUND';
            return done(ssrfErr, null);
          }
        } else if (ipType === 6) {
          const embedded = extractEmbeddedIpv4(clean);
          if (embedded && isCloudMetadataIpv4(embedded)) {
            const ssrfErr: NodeJS.ErrnoException = new Error(
              `DNS resolution to cloud metadata address blocked: ${ip}`
            );
            ssrfErr.code = 'ENOTFOUND';
            return done(ssrfErr, null);
          }
          if (isLinkLocalIpv6(clean)) {
            const ssrfErr: NodeJS.ErrnoException = new Error(
              `DNS resolution to link-local address blocked: ${ip}`
            );
            ssrfErr.code = 'ENOTFOUND';
            return done(ssrfErr, null);
          }
        }

        if (!privateAllowed && isPrivateIp(clean)) {
          const ssrfErr: NodeJS.ErrnoException = new Error(
            `DNS resolution to private/loopback network blocked: ${ip}`
          );
          ssrfErr.code = 'ENOTFOUND';
          return done(ssrfErr, null);
        }
      }

      if (cacheTtlMs > 0) {
        if (safeDnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
          const oldestKey = safeDnsCache.keys().next().value;
          if (oldestKey !== undefined) {
            safeDnsCache.delete(oldestKey);
          }
        }
        const storedAddress = Array.isArray(address)
          ? address.map((item: any) => ({ ...item }))
          : address;
        safeDnsCache.set(cacheKey, {
          address: storedAddress,
          family,
          expiresAt: Date.now() + cacheTtlMs,
        });
      }

      return done(null, address, family);
    });
  };
}
