export const DEFAULT_MAX_MODEL_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB

export const MAX_WORKFLOW_IMPORT_BYTES = 25 * 1024 * 1024; // 25 MiB shared HTTP & Tool ceiling (R2-17)

export const ALLOWED_WORKFLOW_FILE_EXTENSIONS = ['.png', '.json'] as const;

export const DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS = 30_000;

export const DEFAULT_MAX_REDIRECTS = 5;

export class DownloadSizeLimitError extends Error {
  readonly code = 'E_DOWNLOAD_SIZE_LIMIT' as const;
  readonly status = 413;
  readonly maxBytes: number;
  readonly receivedBytes: number;

  constructor(maxBytes: number, receivedBytes: number, message?: string) {
    super(
      message ??
        `下载体积超过安全上限（已接收 ${receivedBytes} bytes，上限 ${maxBytes} bytes），已中止并清理临时文件。`,
    );
    this.name = 'DownloadSizeLimitError';
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

export class DownloadTimeoutError extends Error {
  readonly code = 'E_DOWNLOAD_TIMEOUT' as const;
  readonly status = 504;

  constructor(message: string) {
    super(message);
    this.name = 'DownloadTimeoutError';
  }
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

// Shared only by sibling security modules.
export {
  createAbortError,
  throwIfAborted,
};
