import readline from 'node:readline';
import { zeroizeString } from './auth.js';

export interface PromptAdapter {
  askText(question: string): Promise<string>;
  askSecret(question: string): Promise<string>;
  close(): void;
}

/**
 * Terminal Prompt Adapter for interactive CLI commands.
 * Encapsulates Node readline interfaces, raw TTY event listening,
 * character masking (*), and backspace erasure.
 */
export class TerminalPrompt implements PromptAdapter {
  private rl: readline.Interface | null = null;
  private closed = false;
  private lineQueue: string[] = [];
  private lineWaiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];

  constructor(
    private stdin: NodeJS.ReadStream = process.stdin,
    private stdout: NodeJS.WriteStream = process.stdout
  ) {}

  private ensureInterface(): readline.Interface {
    if (this.rl) {
      return this.rl;
    }
    const rl = readline.createInterface({
      input: this.stdin,
      output: this.stdout,
      terminal: Boolean(this.stdin.isTTY),
    });
    rl.on('line', (line) => {
      const waiter = this.lineWaiters.shift();
      if (waiter) {
        waiter.resolve(line.trim());
      } else {
        this.lineQueue.push(line.trim());
      }
    });
    rl.on('close', () => {
      this.closed = true;
      this.rl = null;
      while (this.lineWaiters.length > 0) {
        const waiter = this.lineWaiters.shift()!;
        waiter.reject(new Error('Input stream closed (EOF) before prompt completed.'));
      }
    });
    this.rl = rl;
    return rl;
  }

  private nextLine(query: string): Promise<string> {
    this.ensureInterface();
    this.stdout.write(query);
    if (this.lineQueue.length > 0) {
      return Promise.resolve(this.lineQueue.shift()!);
    }
    if (this.closed) {
      return Promise.reject(new Error('Input stream closed (EOF) before prompt completed.'));
    }
    return new Promise((resolve, reject) => {
      this.lineWaiters.push({ resolve, reject });
    });
  }

  askText(query: string): Promise<string> {
    return this.nextLine(query);
  }

  askSecret(query: string): Promise<string> {
    if (!this.stdin.isTTY) {
      return this.nextLine(query);
    }

    // Close/pause shared readline momentarily during raw masked TTY password entry
    if (this.rl) {
      this.rl.pause();
    }

    return new Promise((resolve) => {
      this.stdout.write(query);

      let secret = '';
      const onData = (char: Buffer) => {
        const str = char.toString('utf-8');
        switch (str) {
          case '\n':
          case '\r':
          case '\u0004':
            this.stdin.removeListener('data', onData);
            if (this.stdin.isTTY) {
              this.stdin.setRawMode(false);
            }
            this.stdin.pause();
            this.rl?.resume();
            this.stdout.write('\n');
            resolve(secret);
            break;
          case '\u0003': // Ctrl+C
            zeroizeString(secret);
            process.exit(1);
            break;
          case '\u0008': // Backspace
          case '\x7f':
            if (secret.length > 0) {
              secret = secret.slice(0, -1);
              this.stdout.write('\b \b');
            }
            break;
          default:
            secret += str;
            this.stdout.write('*');
            break;
        }
      };

      this.stdin.setRawMode(true);
      this.stdin.resume();
      this.stdin.on('data', onData);
    });
  }

  close(): void {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }
}

/**
 * In-memory Mock Prompt Adapter for deterministic unit testing.
 */
export class MockPromptAdapter implements PromptAdapter {
  private responses: Map<string, string> = new Map();
  public history: string[] = [];

  constructor(responses: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(responses)) {
      this.responses.set(k.toLowerCase(), v);
    }
  }

  setResponse(pattern: string, response: string): void {
    this.responses.set(pattern.toLowerCase(), response);
  }

  private matchResponse(question: string): string {
    this.history.push(question);
    const qLower = question.toLowerCase();
    for (const [key, val] of this.responses.entries()) {
      if (qLower.includes(key)) {
        return val;
      }
    }
    return '';
  }

  async askText(question: string): Promise<string> {
    return this.matchResponse(question);
  }

  async askSecret(question: string): Promise<string> {
    return this.matchResponse(question);
  }

  close(): void {}
}
