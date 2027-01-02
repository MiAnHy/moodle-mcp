import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { getMoodleConfigDir, resolveWindowsOwnerPrincipal } from '../cli/auth.js';
import { scrubSecretStrings, stripSensitiveFields } from '../transformers/sanitizer.js';

export interface AuditEvent {
  timestamp?: string;
  traceId?: string;
  tool: string;
  function?: string;
  riskTier: 'Tier 0' | 'Tier 1' | 'Tier 2' | 'Tier 3' | string;
  user?: {
    id?: number;
    username?: string;
  };
  phase: 'DRY_RUN_PREVIEW' | 'WRITE_INTENT' | 'WRITE_COMMIT' | 'READ_EXECUTE' | 'TRANSACTION_COMMIT';
  status: 'SUCCESS' | 'ERROR' | 'PENDING_HUMAN_CONFIRMATION';
  durationMs?: number;
  sanitizedParams?: Record<string, any>;
  details?: Record<string, any>;
  error?: string;
}

export class AuditLogger {
  private static instance: AuditLogger | null = null;
  private logPath: string;
  private maxSizeBytes: number;
  private maxArchives: number;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(customPath?: string, maxSizeBytes = 25 * 1024 * 1024, maxArchives = 5) {
    this.maxSizeBytes = maxSizeBytes;
    this.maxArchives = maxArchives;

    if (customPath) {
      this.logPath = customPath;
    } else {
      const dir = getMoodleConfigDir();
      if (!fs.existsSync(dir)) {
        try {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        } catch {
          // directory creation fallback
        }
      }
      this.logPath = path.join(dir, 'audit.jsonl');
    }
  }

  public static getInstance(): AuditLogger {
    if (!AuditLogger.instance) {
      AuditLogger.instance = new AuditLogger();
    }
    return AuditLogger.instance;
  }

  public getLogPath(): string {
    return this.logPath;
  }

  /**
   * Applies restrictive file permissions (0600 on POSIX, owner-SID Full Control icacls on Windows).
   */
  private secureLogFile(filePath: string): void {
    try {
      if (process.platform === 'win32') {
        const principal = resolveWindowsOwnerPrincipal();
        if (principal) {
          execFileSync(
            'icacls',
            [filePath, '/inheritance:r', '/grant:r', `${principal}:(F)`],
            { stdio: 'pipe', windowsHide: true }
          );
        }
      } else {
        fs.chmodSync(filePath, 0o600);
      }
    } catch {
      // Non-fatal for audit log in restricted CI sandboxes
    }
  }

  private rotationCounter = 0;
  private trackedBytes: number | null = null;

  /**
   * Rotates audit log if file size exceeds maxSizeBytes threshold (tracks bytes in memory to avoid statSync per write).
   */
  private rotateIfNecessary(): void {
    try {
      if (this.trackedBytes === null) {
        if (!fs.existsSync(this.logPath)) {
          this.trackedBytes = 0;
          return;
        }
        this.trackedBytes = fs.statSync(this.logPath).size;
      }
      if (this.trackedBytes >= this.maxSizeBytes) {
        if (!fs.existsSync(this.logPath)) {
          this.trackedBytes = 0;
          return;
        }
        this.rotationCounter++;
        const timestamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(this.rotationCounter).padStart(4, '0')}`;
        const dir = path.dirname(this.logPath);
        const ext = path.extname(this.logPath) || '.jsonl';
        const base = path.basename(this.logPath, ext);
        const archivePath = path.join(dir, `${base}.${timestamp}${ext}`);

        fs.renameSync(this.logPath, archivePath);
        this.trackedBytes = 0;
        this.secureLogFile(archivePath);

        // Prune older archives
        const files = fs.readdirSync(dir);
        const prefix = `${base}.`;
        const activeFileName = path.basename(this.logPath);
        const archiveFiles = files
          .filter((f) => f !== activeFileName && f.startsWith(prefix) && f.endsWith(ext))
          .map((f) => ({
            name: f,
            fullPath: path.join(dir, f),
          }))
          .sort((a, b) => b.name.localeCompare(a.name));

        if (archiveFiles.length > this.maxArchives) {
          for (const old of archiveFiles.slice(this.maxArchives)) {
            try {
              fs.unlinkSync(old.fullPath);
            } catch {
              // ignore
            }
          }
        }
      }
    } catch (err) {
      this.trackedBytes = null;
      console.error('[AuditLogger] Log rotation error:', err);
    }
  }

  /**
   * Rejects symlinks / NTFS junctions on logPath and its parent directory.
   */
  private assertNotSymlinkOrJunction(targetPath: string): void {
    const parentDir = path.dirname(targetPath);
    if (fs.existsSync(parentDir)) {
      const parentStat = fs.lstatSync(parentDir);
      if (parentStat.isSymbolicLink()) {
        throw new Error(`Audit log parent directory is a symlink/junction: ${parentDir}`);
      }
      // On Windows, NTFS directory junctions may report isSymbolicLink() === true in Node 22,
      // and realpathSync differs from resolve() if any path component is a junction/reparse point.
      const resolvedParent = path.resolve(parentDir);
      const realParent = fs.realpathSync(parentDir);
      if (
        process.platform === 'win32'
          ? resolvedParent.toLowerCase() !== realParent.toLowerCase()
          : resolvedParent !== realParent
      ) {
        throw new Error(`Audit log parent directory traverses a symlink/junction: ${parentDir}`);
      }
    }
    if (fs.existsSync(targetPath)) {
      const fileStat = fs.lstatSync(targetPath);
      if (fileStat.isSymbolicLink()) {
        throw new Error(`Audit log path is a symlink: ${targetPath}`);
      }
    }
  }

  /**
   * Appends an audit event to audit.jsonl in an append-only, serialized sequence with size-based rollover.
   */
  public log(event: AuditEvent): Promise<void> {
    const enrichedEvent = {
      timestamp: event.timestamp || new Date().toISOString(),
      traceId: event.traceId || crypto.randomUUID(),
      tool: event.tool,
      function: event.function,
      riskTier: event.riskTier,
      user: event.user,
      phase: event.phase,
      status: event.status,
      durationMs: event.durationMs,
      sanitizedParams: event.sanitizedParams ? stripSensitiveFields(event.sanitizedParams) : undefined,
      details: event.details ? stripSensitiveFields(event.details) : undefined,
      error: event.error ? scrubSecretStrings(event.error) : undefined,
    };

    const line = scrubSecretStrings(JSON.stringify(enrichedEvent)) + '\n';
    const isFailClosed =
      process.env.AUDIT_FAIL_CLOSED === 'true' ||
      event.phase === 'WRITE_INTENT' ||
      event.phase === 'WRITE_COMMIT' ||
      event.phase === 'TRANSACTION_COMMIT';

    const writePromise = this.writeQueue.then(async () => {
      this.assertNotSymlinkOrJunction(this.logPath);
      this.rotateIfNecessary();
      const wasEmpty = this.trackedBytes === 0 && !fs.existsSync(this.logPath);
      await fs.promises.appendFile(this.logPath, line, { encoding: 'utf8', mode: 0o600 });
      this.trackedBytes = (this.trackedBytes ?? 0) + Buffer.byteLength(line, 'utf8');
      if (wasEmpty) {
        this.secureLogFile(this.logPath);
      }
    });

    this.writeQueue = writePromise.catch((err) => {
      console.error('[AuditLogger] Failed to write audit event:', err);
    });

    return isFailClosed ? writePromise : this.writeQueue;
  }
}
