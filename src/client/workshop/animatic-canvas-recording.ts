const codec = 'video/webm;codecs=vp8';
const maxBytes = 4 * 1024 * 1024;
const maxFrames = 48;
const maxPixels = 640 * 360;
let recordingActive = false;

export interface AnimaticCanvasRecordingOptions {
  readonly confirmed: true;
  readonly frameCount: number;
  readonly fps: 8 | 12 | 16 | 24;
  /** Optional lower-only ceiling for callers with less space. */
  readonly byteLimit?: number;
  readonly signal?: AbortSignal;
}

export interface AnimaticCanvasWebM {
  readonly blob: Blob;
  readonly codec: 'vp8';
  readonly width: number;
  readonly height: number;
  /** Submitted draw requests; the browser owns mux timing and actual encoded frame count. */
  readonly requestedFrames: number;
}

type DrawFrame = (index: number) => void;
const canceled = () => new DOMException('Animatic canvas recording was canceled.', 'AbortError');

function validSize(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width >= 16 && height >= 16 &&
    width <= 640 && height <= 640 && width * height <= maxPixels;
}
function isWebM(type: string): boolean {
  const mime = type.toLowerCase().replace(/\s+/g, '');
  return mime === 'video/webm' || mime === codec;
}

/** Explicit local video-only canvas capture. The app owns and paints the mounted canvas.
 *  No audio, device access, asset loading, file operations or automatic download. */
export async function recordAnimaticCanvasWebM(
  canvas: HTMLCanvasElement, drawFrame: DrawFrame, options: AnimaticCanvasRecordingOptions,
): Promise<AnimaticCanvasWebM> {
  if (options.confirmed !== true) throw new Error('Confirm local canvas recording first.');
  if (options.signal?.aborted) throw canceled();
  if (typeof HTMLCanvasElement === 'undefined' || !(canvas instanceof HTMLCanvasElement) ||
      canvas.ownerDocument !== document || !canvas.isConnected || typeof canvas.captureStream !== 'function' ||
      typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported(codec)) {
    throw new Error('Local VP8 canvas capture is unavailable.');
  }
  const { width, height } = canvas;
  const { fps, frameCount, signal } = options;
  const limit = options.byteLimit ?? maxBytes;
  if (!validSize(width, height) || ![8, 12, 16, 24].includes(fps) ||
      !Number.isInteger(frameCount) || frameCount < 2 || frameCount > maxFrames ||
      !Number.isInteger(limit) || limit < 32 || limit > maxBytes || typeof drawFrame !== 'function') {
    throw new RangeError('Invalid local canvas recording bounds.');
  }

  if (recordingActive) throw new Error('A local canvas recording is already active.');
  recordingActive = true;
  const period = 1000 / fps;
  const wallLimit = Math.ceil(period * frameCount) + 1200;
  return new Promise<AnimaticCanvasWebM>((resolve, reject) => {
    let stream: MediaStream | undefined;
    let recorder: MediaRecorder | undefined;
    let track: CanvasCaptureMediaStreamTrack | undefined;
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let settled = false, stopping = false;
    let bytes = 0, requested = 0;
    const deadline = performance.now() + wallLimit;
    const chunks: Blob[] = [];

    const sourceStillValid = () => canvas.isConnected && canvas.ownerDocument === document &&
      canvas.width === width && canvas.height === height && track?.readyState === 'live' && (requested === 0 || !track.muted);

    function cleanup() {
      clearTimeout(frameTimer);
      clearTimeout(watchdog);
      signal?.removeEventListener('abort', onAbort);
      recorder?.removeEventListener('dataavailable', onData);
      recorder?.removeEventListener('stop', onStop);
      recorder?.removeEventListener('error', onRecorderError);
      track?.removeEventListener('ended', onSourceUnavailable);
      track?.removeEventListener('mute', onSourceUnavailable);
      try {
        if (recorder && recorder.state !== 'inactive') recorder.stop();
      } catch { /* Discard the entire recording, and release the track even if the recorder fails. */ }
      for (const input of stream?.getTracks() ?? []) {
        try { input.stop(); } catch { /* Release any remaining tracks. */ }
      }
      chunks.length = 0;
      recordingActive = false;
    }
    function fail(error: Error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }
    function onAbort() { fail(canceled()); }
    function onSourceUnavailable() { fail(new Error('The local canvas is no longer available.')); }
    function onRecorderError() { fail(new Error('The browser could not record the local canvas.')); }
    function checkLive(): boolean {
      if (settled) return false;
      if (signal?.aborted) { onAbort(); return false; }
      if (performance.now() > deadline) {
        fail(new Error('The local recording exceeded its time limit.'));
        return false;
      }
      if (!sourceStillValid()) { onSourceUnavailable(); return false; }
      return true;
    }
    function onData(event: BlobEvent) {
      if (!checkLive() || !event.data.size) return;
      if ((event.data.type && !isWebM(event.data.type)) ||
          chunks.length >= 128 || event.data.size > limit - bytes) {
        fail(new RangeError('The browser recording format or byte budget was exceeded.'));
        return;
      }
      bytes += event.data.size;
      chunks.push(event.data);
    }
    function onStop() {
      if (!checkLive()) return;
      if (!stopping || requested !== frameCount || !bytes) {
        fail(new Error('The browser did not finish recording the expected canvas sequence.'));
        return;
      }
      let blob: Blob;
      try { blob = new Blob(chunks, { type: 'video/webm' }); }
      catch { onRecorderError(); return; }
      if (blob.size !== bytes || blob.size > limit) {
        fail(new RangeError('The recorded canvas exceeded its byte budget.'));
        return;
      }
      settled = true;
      cleanup();
      resolve({ blob, codec: 'vp8', width, height, requestedFrames: requested });
    }
    function stopAfterFinalFrame() {
      if (!checkLive() || !recorder) return;
      if (recorder.state !== 'recording') { onRecorderError(); return; }
      stopping = true;
      try { recorder.stop(); } catch { onRecorderError(); }
    }
    function frame() {
      if (!checkLive() || !track) return;
      try {
        if (drawFrame(requested) !== undefined) {
          fail(new Error('Canvas painting must be synchronous.'));
          return;
        }
        if (!checkLive()) return;
        track.requestFrame();
      } catch {
        fail(new Error('The approved canvas frame could not be captured.'));
        return;
      }
      requested++;
      frameTimer = setTimeout(requested === frameCount ? stopAfterFinalFrame : frame, period);
    }

    try {
      stream = canvas.captureStream(0);
      const inputs = stream.getTracks();
      const input = inputs[0] as CanvasCaptureMediaStreamTrack | undefined;
      if (inputs.length !== 1 || !input || input.kind !== 'video' || typeof input.requestFrame !== 'function') {
        fail(new Error('Local capture did not provide exactly one controllable video track.'));
        return;
      }
      track = input;
      recorder = new MediaRecorder(stream, { mimeType: codec, videoBitsPerSecond: 1_000_000 });
      if (!isWebM(recorder.mimeType)) {
        fail(new Error('The browser did not accept the requested WebM format.'));
        return;
      }
      track.addEventListener('ended', onSourceUnavailable);
      track.addEventListener('mute', onSourceUnavailable);
      recorder.addEventListener('dataavailable', onData);
      recorder.addEventListener('stop', onStop);
      recorder.addEventListener('error', onRecorderError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      watchdog = setTimeout(() => fail(new Error('The local recording exceeded its time limit.')), wallLimit);
      recorder.start(100);
      // A manual canvas track may need its first requested frame before the recorder emits start.
      frameTimer = setTimeout(frame, 0);
    } catch {
      fail(new Error('The browser could not start local canvas recording.'));
    }
  });
}
