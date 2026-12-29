import { parentPort } from 'node:worker_threads';
import {
  newAsyncRuntime,
  QuickJSAsyncContext,
  QuickJSHandle,
} from 'quickjs-emscripten';

interface RunMessage {
  type: 'run';
  code: string;
  effectiveTimeout: number;
}

interface CallResultMessage {
  type: 'call_result';
  id: number;
  ok: boolean;
  value?: any;
  error?: string;
}

const MAX_ARRAY_DUMP = 10_000;
const MAX_DEPTH_DUMP = 64;

function safeJsonStringify(val: any): string {
  return JSON.stringify(val ?? null, (_k, v) =>
    typeof v === 'bigint' ? v.toString() : v
  );
}

function normalizeForTransfer(
  val: any,
  seen = new WeakSet<object>(),
  depth = 0
): any {
  if (val === null || val === undefined) return val;
  if (typeof val === 'bigint') return val.toString();
  if (typeof val !== 'object') return val;
  if (depth >= MAX_DEPTH_DUMP) return '[MaxDepth]';
  if (seen.has(val)) return '[Circular]';
  seen.add(val);

  if (Array.isArray(val)) {
    const limit = Math.min(val.length, MAX_ARRAY_DUMP);
    const out: any[] = [];
    for (let i = 0; i < limit; i++) {
      out.push(normalizeForTransfer(val[i], seen, depth + 1));
    }
    if (val.length > MAX_ARRAY_DUMP) {
      out.push(`[Truncated: array length ${val.length} exceeded ${MAX_ARRAY_DUMP}]`);
    }
    return out;
  }

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = normalizeForTransfer(v, seen, depth + 1);
  }
  return out;
}

function toHandle(vm: QuickJSAsyncContext, val: any): QuickJSHandle {
  const jsonStr = safeJsonStringify(val ?? null);
  const jsonHandle = vm.newString(jsonStr);
  const jsonGlobal = vm.getProp(vm.global, 'JSON');
  const parseFn = vm.getProp(jsonGlobal, 'parse');
  const parsed = vm.callFunction(parseFn, jsonGlobal, jsonHandle);
  jsonHandle.dispose();
  jsonGlobal.dispose();
  parseFn.dispose();
  if (parsed.error) {
    return parsed.error;
  }
  return parsed.value;
}

const pendingCalls = new Map<
  number,
  { resolve: (val: any) => void; reject: (err: Error) => void }
>();
let nextCallId = 1;

async function executeRun(input: RunMessage): Promise<void> {
  if (!parentPort) {
    throw new Error('quickjs-worker must run inside a worker_threads Worker.');
  }

  const { code, effectiveTimeout } = input;
  const deadline = Date.now() + effectiveTimeout;
  const scriptLogs: string[] = [];
  pendingCalls.clear();

  let runtime: any = null;
  let vmContext: QuickJSAsyncContext | null = null;

  try {
    runtime = await newAsyncRuntime({
      memoryLimitBytes: 16 * 1024 * 1024,
      maxStackSizeBytes: 512 * 1024,
    });

    runtime.setInterruptHandler(() => Date.now() > deadline);
    const vm = runtime.newContext();
    vmContext = vm;

    const consoleObj = vm.newObject();
    const logFn = vm.newFunction('log', (...argHandles: QuickJSHandle[]) => {
      if (scriptLogs.length >= 200) return;
      const line = argHandles
        .map((h) => {
          try {
            const d = vm.dump(h);
            return typeof d === 'object' ? safeJsonStringify(d) : String(d);
          } catch {
            return '[Unserializable]';
          }
        })
        .join(' ');
      scriptLogs.push(line.length > 4096 ? `${line.slice(0, 4096)}\n... [TRUNCATED: exceeded 4096 chars]` : line);
    });
    vm.setProp(consoleObj, 'log', logFn);
    logFn.dispose();
    vm.setProp(vm.global, 'console', consoleObj);
    consoleObj.dispose();

    const moodleObj = vm.newObject();
    const callFn = vm.newAsyncifiedFunction(
      'call',
      async (fnNameHandle: QuickJSHandle, paramsHandle?: QuickJSHandle) => {
        if (Date.now() > deadline) {
          throw new Error(`Script execution deadline (${effectiveTimeout}ms) exceeded.`);
        }

        let functionName: any = '';
        try {
          functionName = vm.dump(fnNameHandle);
        } catch {
          throw new Error('Invalid function name provided.');
        }

        let functionParams: any = {};
        if (paramsHandle) {
          try {
            const dumped = vm.dump(paramsHandle);
            if (dumped !== undefined && dumped !== null) {
              functionParams = normalizeForTransfer(dumped);
            }
          } catch {
            functionParams = {};
          }
        }

        const id = nextCallId++;
        const result = await new Promise<any>((resolve, reject) => {
          pendingCalls.set(id, { resolve, reject });
          parentPort!.postMessage({
            type: 'call',
            id,
            functionName,
            functionParams,
          });
        });

        return toHandle(vm, result);
      }
    );

    vm.setProp(moodleObj, 'call', callFn);
    callFn.dispose();
    vm.setProp(vm.global, 'moodle', moodleObj);
    moodleObj.dispose();

    const evalResult = await vm.evalCodeAsync(code);

    if (evalResult.error) {
      let errorDetails: any = 'Execution error';
      try {
        errorDetails = normalizeForTransfer(vm.dump(evalResult.error));
      } catch {
        // fallback
      }
      evalResult.error.dispose();
      parentPort.postMessage({
        type: 'done',
        ok: false,
        errorDetails,
        scriptLogs,
      });
      return;
    }

    let scriptOutput: any = undefined;
    try {
      scriptOutput = normalizeForTransfer(vm.dump(evalResult.value));
    } catch {
      scriptOutput = '[Unserializable output]';
    }
    evalResult.value.dispose();

    parentPort.postMessage({
      type: 'done',
      ok: true,
      scriptOutput,
      scriptLogs,
    });
  } finally {
    pendingCalls.clear();
    if (vmContext) {
      try {
        vmContext.dispose();
      } catch {
        // ignore
      }
    }
    if (runtime) {
      try {
        runtime.dispose();
      } catch {
        // ignore
      }
    }
  }
}

if (parentPort) {
  parentPort.on('message', (msg: RunMessage | CallResultMessage) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'call_result') {
      const pending = pendingCalls.get(msg.id);
      if (!pending) return;
      pendingCalls.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.value);
      } else {
        pending.reject(new Error(msg.error || 'Moodle call failed'));
      }
      return;
    }
    if (msg.type === 'run') {
      executeRun(msg).catch((err) => {
        parentPort?.postMessage({
          type: 'done',
          ok: false,
          errorDetails: err?.message || String(err),
          scriptLogs: [],
        });
      });
    }
  });
}
