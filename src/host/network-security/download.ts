import { createHash } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { type SafeHttpResponse } from './http-request.js';
import {
  DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS,
  DEFAULT_MAX_MODEL_DOWNLOAD_BYTES,
  DownloadSizeLimitError,
  DownloadTimeoutError,
  createAbortError,
  throwIfAborted,
} from './common.js';

export async function* readActiveChunks(response: SafeHttpResponse, idleMs: number, signal?: AbortSignal) {
  const iterator = response.bodyStream[Symbol.asyncIterator]();
  let idleDeadline = Date.now() + idleMs;
  try {
    while (true) {
      const budget = computeChunkTimeoutMs(idleMs, Math.min(idleDeadline, response.deadlineMs ?? Infinity));
      const next = await readNextChunkWithTimeout(iterator, budget, signal);
      if (next.done) return;
      const bytes = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
      if (!bytes.length) continue;
      idleDeadline = Date.now() + idleMs;
      yield bytes;
    }
  } finally {
    response.bodyStream.destroy();
    response.dispose();
  }
}

export async function readSafeStreamToBuffer(
  response: SafeHttpResponse,
  maxBytes = 8 * 1024 * 1024,
  options?: {
    readonly idleReadTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
    readonly deadlineMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<Buffer> {
  const idleReadTimeoutMs = options?.idleReadTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS;
  const computedFromTimeout =
    options?.totalTimeoutMs !== undefined ? Date.now() + Math.max(1, options.totalTimeoutMs) : null;
  const totalDeadlineMs =
    options?.deadlineMs ??
    (response.deadlineMs !== undefined && computedFromTimeout !== null
      ? Math.min(response.deadlineMs, computedFromTimeout)
      : (response.deadlineMs ?? computedFromTimeout));

  const contentLen = Number.parseInt(response.headers['content-length'] ?? '', 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    response.bodyStream.destroy();
    response.dispose();
    throw new DownloadSizeLimitError(maxBytes, contentLen);
  }

  const chunks: Buffer[] = [];
  let total = 0;

  try {
    const iterator = response.bodyStream[Symbol.asyncIterator]();
    while (true) {
      throwIfAborted(options?.signal);
      const waitBudget = computeChunkTimeoutMs(idleReadTimeoutMs, totalDeadlineMs);
      const next = await readNextChunkWithTimeout(iterator, waitBudget, options?.signal);
      if (next.done) break;
      const buf = Buffer.isBuffer(next.value)
        ? next.value
        : Buffer.from(next.value as Uint8Array | string);
      total += buf.length;
      if (total > maxBytes) {
        throw new DownloadSizeLimitError(maxBytes, total);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  } catch (err) {
    response.bodyStream.destroy();
    throw err;
  } finally {
    response.dispose();
  }
}

function computeChunkTimeoutMs(idleReadTimeoutMs: number, totalDeadlineMs: number | null): number {
  if (totalDeadlineMs === null) {
    return Math.max(1, idleReadTimeoutMs);
  }
  const remaining = totalDeadlineMs - Date.now();
  if (remaining <= 0) {
    throw new DownloadTimeoutError('下载总时限已超时，已中止传输并清理临时文件。');
  }
  return Math.max(1, Math.min(idleReadTimeoutMs, remaining));
}

async function readNextChunkWithTimeout(
  iterator: AsyncIterator<unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<IteratorResult<unknown>> {
  throwIfAborted(signal);
  return await new Promise<IteratorResult<unknown>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new DownloadTimeoutError(
          `响应体读取停滞超过 ${timeoutMs}ms，已中止本次传输。`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    iterator.next().then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

async function waitForWriteStreamStep(
  stream: Pick<WriteStream, 'once' | 'removeListener'>,
  resolveEvent: 'open' | 'drain' | 'finish' | 'close',
  totalDeadlineMs: number,
  idleTimeoutMs: number,
  signal: AbortSignal | undefined,
  timeoutMessage: string,
  trigger?: () => void,
): Promise<void> {
  throwIfAborted(signal);
  const waitMs = computeChunkTimeoutMs(idleTimeoutMs, totalDeadlineMs);
  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener(resolveEvent, onResolve);
      stream.removeListener('error', onError);
      stream.removeListener('close', onPrematureClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const onResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onPrematureClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (resolveEvent === 'close') {
        resolve();
      } else {
        reject(new Error(`写入流在等待 ${resolveEvent} 时提前关闭。`));
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DownloadTimeoutError(timeoutMessage));
    }, waitMs);
    timer.unref?.();

    stream.once(resolveEvent, onResolve);
    stream.once('error', onError);
    if (resolveEvent !== 'close') {
      stream.once('close', onPrematureClose);
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      trigger?.();
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Streams an HTTP response directly to an exclusive `.part` file (`flags: 'wx'`) while:
 * - Computing SHA-256 over the exact bytes written to disk
 * - Enforcing `maxBytes` on both `Content-Length` and actual streamed bytes (chunked / lying header)
 * - Enforcing a SINGLE absolute `deadlineMs` across open, read, disk `drain` backpressure, `end`, and `close` (R1-16)
 * - Guaranteeing both read & write streams are destroyed and `.part` is deleted on every failure path
 */
export async function streamDownloadToPartFile(params: {
  readonly response: SafeHttpResponse;
  readonly partPath: string;
  readonly maxBytes?: number;
  readonly expectedTotalBytes?: number;
  readonly totalTimeoutMs: number;
  readonly deadlineMs?: number;
  readonly idleReadTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (receivedBytes: number, totalBytes: number) => void;
  readonly createWriteStreamFn?: (partPath: string) => WriteStream;
}): Promise<{ readonly receivedBytes: number; readonly sha256: string }> {
  const maxBytes = Math.max(1, params.maxBytes ?? DEFAULT_MAX_MODEL_DOWNLOAD_BYTES);
  const idleReadTimeoutMs = Math.max(
    1,
    params.idleReadTimeoutMs ?? Math.min(DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS, params.totalTimeoutMs),
  );
  const fallbackDeadlineMs = Date.now() + Math.max(1, params.totalTimeoutMs);
  const totalDeadlineMs =
    params.deadlineMs ??
    (params.response.deadlineMs !== undefined
      ? Math.min(params.response.deadlineMs, fallbackDeadlineMs)
      : fallbackDeadlineMs);

  const contentLengthHeader = Number.parseInt(params.response.headers['content-length'] ?? '', 10);
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
    params.response.bodyStream.destroy();
    params.response.dispose();
    throw new DownloadSizeLimitError(maxBytes, contentLengthHeader);
  }

  const announcedTotal =
    Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
      ? contentLengthHeader
      : Math.max(0, params.expectedTotalBytes ?? 0);

  const hash = createHash('sha256');
  let receivedBytes = 0;
  let lastEmitBytes = 0;
  let outStream: WriteStream | null = null;
  let stickyWriteError: Error | null = null;
  let detachWriteErrorListener: (() => void) | null = null;
  const combinedAbort = new AbortController();
  const forwardExternalAbort = () => {
    combinedAbort.abort(createAbortError(params.signal));
  };
  if (params.signal) {
    if (params.signal.aborted) {
      combinedAbort.abort(createAbortError(params.signal));
    } else {
      params.signal.addEventListener('abort', forwardExternalAbort, { once: true });
    }
  }

  try {
    throwIfAborted(params.signal);
    if (totalDeadlineMs <= Date.now()) {
      throw new DownloadTimeoutError('下载总时限已超时，已中止传输并清理临时文件。');
    }

    outStream = params.createWriteStreamFn
      ? params.createWriteStreamFn(params.partPath)
      : createWriteStream(params.partPath, { flags: 'wx' });

    // R1-16 P1: Attach a persistent stream-lifetime `'error'` listener BEFORE any `await` so
    // background libuv disk errors occurring while awaiting the next network chunk NEVER escape
    // as uncaught `'error'` events, and immediately abort the pending network read!
    const attachedStream = outStream;
    const onStreamLifetimeError = (err: unknown) => {
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (!stickyWriteError) {
        stickyWriteError = normalized;
      }
      combinedAbort.abort(normalized);
    };
    attachedStream.on('error', onStreamLifetimeError);
    detachWriteErrorListener = () => {
      attachedStream.removeListener('error', onStreamLifetimeError);
    };

    const rethrowStickyWriteErrorIfAny = () => {
      if (stickyWriteError) {
        throw stickyWriteError;
      }
    };

    await waitForWriteStreamStep(
      outStream,
      'open',
      totalDeadlineMs,
      idleReadTimeoutMs,
      combinedAbort.signal,
      '打开临时下载文件超时，已中止传输并清理部分文件。',
    );
    rethrowStickyWriteErrorIfAny();

    const iterator = params.response.bodyStream[Symbol.asyncIterator]();
    while (true) {
      rethrowStickyWriteErrorIfAny();
      throwIfAborted(params.signal);
      const waitBudget = computeChunkTimeoutMs(idleReadTimeoutMs, totalDeadlineMs);
      let next: IteratorResult<unknown>;
      try {
        next = await readNextChunkWithTimeout(iterator, waitBudget, combinedAbort.signal);
      } catch (readErr) {
        rethrowStickyWriteErrorIfAny();
        throw readErr;
      }
      rethrowStickyWriteErrorIfAny();
      if (next.done) break;
      const buf = Buffer.isBuffer(next.value)
        ? next.value
        : Buffer.from(next.value as Uint8Array | string);
      if (buf.length === 0) continue;

      if (receivedBytes + buf.length > maxBytes) {
        throw new DownloadSizeLimitError(maxBytes, receivedBytes + buf.length);
      }

      hash.update(buf);
      receivedBytes += buf.length;

      const wroteImmediately = outStream.write(buf);
      rethrowStickyWriteErrorIfAny();
      if (!wroteImmediately) {
        await waitForWriteStreamStep(
          outStream,
          'drain',
          totalDeadlineMs,
          idleReadTimeoutMs,
          combinedAbort.signal,
          '写入磁盘背压 drain 等待超时，已销毁双端流并清理部分文件。',
        );
        rethrowStickyWriteErrorIfAny();
      }

      if (
        params.onProgress &&
        (receivedBytes - lastEmitBytes >= 64 * 1024 ||
          (announcedTotal > 0 && receivedBytes >= announcedTotal))
      ) {
        lastEmitBytes = receivedBytes;
        params.onProgress(receivedBytes, Math.max(announcedTotal, receivedBytes));
      }
    }

    rethrowStickyWriteErrorIfAny();
    await waitForWriteStreamStep(
      outStream,
      'close',
      totalDeadlineMs,
      idleReadTimeoutMs,
      combinedAbort.signal,
      '刷新关闭临时下载文件超时，已销毁流并清理部分文件。',
      () => {
        outStream!.end();
      },
    );
    rethrowStickyWriteErrorIfAny();
    detachWriteErrorListener?.();
    detachWriteErrorListener = null;
    outStream = null;

    return {
      receivedBytes,
      sha256: hash.digest('hex').toLowerCase(),
    };
  } catch (err) {
    const effectiveErr = stickyWriteError ?? err;
    params.response.bodyStream.destroy();
    if (outStream) {
      const closing = outStream;
      outStream = null;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(guardTimer);
          resolve();
        };
        const guardTimer = setTimeout(finish, 200);
        guardTimer.unref?.();
        closing.once('close', finish);
        closing.once('error', finish);
        closing.destroy();
      });
    }
    detachWriteErrorListener?.();
    detachWriteErrorListener = null;
    await rm(params.partPath, { force: true }).catch(() => {});
    throw effectiveErr;
  } finally {
    params.signal?.removeEventListener('abort', forwardExternalAbort);
    params.response.dispose();
  }
}
