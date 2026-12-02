import { emit, emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Bounds } from "./windowGeometry";

export const dockEvents = { request: "dock-note-request", ack: "dock-note-complete" } as const;
export const arrangeEvents = { request: "arrange-note-request", ack: "arrange-note-complete" } as const;
export type DockRequest = { id: string; side: "left" | "right" };
export type ArrangeRequest = { id: string; bounds: Bounds };

const DEFAULT_TIMEOUT = 5000;
// Keep protocol fields alongside the command data for existing visibility clients.
type CommandRequest<T> = T & { requestId: string; expiresAt: number };
type CommandAck = { requestId: string; success: boolean; message?: string };
type CommandOptions = { timeoutMs?: number; retryMs?: number; timeoutMessage?: string; fallbackError?: string };

export async function requestWindowCommand<T extends object>(
  label: string, requestEvent: string, ackEvent: string, payload: T,
  { timeoutMs = DEFAULT_TIMEOUT, retryMs = 250, timeoutMessage = "窗口响应超时，请重试", fallbackError = "窗口操作失败" }: CommandOptions = {},
): Promise<void> {
  const requestId = crypto.randomUUID();
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const completed = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  const unlisten = await listen<CommandAck>(ackEvent, ({ payload }) => {
    if (payload.requestId !== requestId) return;
    if (payload.success) resolve();
    else reject(new Error(payload.message || fallbackError));
  });
  const request: CommandRequest<T> = { ...payload, requestId, expiresAt: Date.now() + timeoutMs };
  const timeout = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  let retry: ReturnType<typeof setTimeout>;
  function send() {
    void emitTo(label, requestEvent, request).catch(reject);
    retry = setTimeout(send, retryMs);
  }
  try {
    // Delivery only starts the operation. Its acknowledgement completes it.
    send();
    await completed;
  } finally {
    clearTimeout(timeout);
    clearTimeout(retry!);
    unlisten();
  }
}

export async function listenWindowCommand<T extends object>(
  requestEvent: string, ackEvent: string, handler: (payload: T, expiresAt: number) => Promise<void>,
): Promise<UnlistenFn> {
  let pending = Promise.resolve();
  let disposed = false;
  const results = new Map<string, Promise<CommandAck>>();
  const cleanupTimers = new Set<ReturnType<typeof setTimeout>>();
  const unlisten = await listen<CommandRequest<T>>(requestEvent, ({ payload }) => {
    let result = results.get(payload.requestId);
    if (!result) {
      result = pending.then(async (): Promise<CommandAck> => {
        try {
          if (Date.now() >= payload.expiresAt) throw new Error("窗口请求已超时，请重试");
          await handler(payload, payload.expiresAt);
          return { requestId: payload.requestId, success: true };
        } catch (error) {
          return { requestId: payload.requestId, success: false,
            message: error instanceof Error ? error.message : String(error) };
        }
      });
      // Cache before the queued handler starts, including while it is still running.
      results.set(payload.requestId, result);
      pending = result.then(() => {});
      void result.then(() => {
        if (disposed) return;
        const timer = setTimeout(() => {
          results.delete(payload.requestId);
          cleanupTimers.delete(timer);
        }, Math.max(DEFAULT_TIMEOUT, payload.expiresAt - Date.now()));
        cleanupTimers.add(timer);
      });
    }
    // Duplicates replay the same result without enqueuing another operation.
    void result.then(ack => emit(ackEvent, ack)).catch(() => {
      // A lost acknowledgement is retried by the caller without blocking the queue.
    });
  }, { target: getCurrentWindow().label });
  return () => {
    disposed = true;
    unlisten();
    cleanupTimers.forEach(clearTimeout);
    cleanupTimers.clear();
    results.clear();
  };
}
