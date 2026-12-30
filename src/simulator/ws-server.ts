import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export class WsConnection {
  readonly clientId: string;
  private readonly socket: Duplex;
  private closed = false;
  private incomingBuffer: Buffer = Buffer.alloc(0);
  private readonly onCloseCallback: () => void;

  constructor(clientId: string, socket: Duplex, onClose: () => void) {
    this.clientId = clientId;
    this.socket = socket;
    this.onCloseCallback = onClose;

    socket.on('data', (chunk: Buffer) => {
      this.handleData(chunk);
    });
    socket.on('close', () => {
      this.markClosed();
    });
    socket.on('error', () => {
      this.markClosed();
    });
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  sendJson(payload: unknown): void {
    if (!this.isOpen) return;
    const textBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    this.socket.write(encodeWsFrame(0x1, textBuf));
  }

  /**
   * Sends a ComfyUI binary preview frame:
   * 4-byte uint32BE event type (1 = PREVIEW_IMAGE)
   * + 4-byte uint32BE format (2 = PNG, 1 = JPEG)
   * + image payload bytes.
   */
  sendComfyBinaryPreviewPng(pngBytes: Buffer): void {
    if (!this.isOpen) return;
    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(1, 0); // BinaryEventTypes.PREVIEW_IMAGE
    prefix.writeUInt32BE(2, 4); // PNG
    this.socket.write(encodeWsFrame(0x2, Buffer.concat([prefix, pngBytes])));
  }

  close(code = 1000): void {
    if (!this.isOpen) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    try {
      this.socket.write(encodeWsFrame(0x8, body));
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.markClosed();
  }

  destroy(): void {
    this.markClosed();
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onCloseCallback();
  }

  private handleData(chunk: Buffer): void {
    this.incomingBuffer = Buffer.concat([this.incomingBuffer, chunk]);
    while (this.incomingBuffer.length >= 2) {
      const byte0 = this.incomingBuffer[0] ?? 0;
      const byte1 = this.incomingBuffer[1] ?? 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.incomingBuffer.length < 4) return;
        payloadLen = this.incomingBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.incomingBuffer.length < 10) return;
        payloadLen = Number(this.incomingBuffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + payloadLen;
      if (this.incomingBuffer.length < frameEnd) return;

      const payload = Buffer.alloc(payloadLen);
      if (masked) {
        const mask = this.incomingBuffer.subarray(offset, offset + 4);
        const raw = this.incomingBuffer.subarray(offset + 4, frameEnd);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = (raw[i] ?? 0) ^ (mask[i % 4] ?? 0);
        }
      } else {
        this.incomingBuffer.copy(payload, 0, offset, frameEnd);
      }

      this.incomingBuffer = this.incomingBuffer.subarray(frameEnd);

      if (opcode === 0x8) {
        // Close frame
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (this.isOpen) {
          this.socket.write(encodeWsFrame(0xa, payload));
        }
      }
    }
  }
}

export function handleWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  onClient: (conn: WsConnection) => void,
): boolean {
  const upgradeHeader = String(req.headers.upgrade ?? '').toLowerCase();
  const wsKey = req.headers['sec-websocket-key'];
  if (upgradeHeader !== 'websocket' || typeof wsKey !== 'string' || wsKey.length === 0) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return false;
  }

  const parsedUrl = new URL(req.url ?? '/ws', 'http://127.0.0.1');
  if (parsedUrl.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return false;
  }

  const acceptKey = createHash('sha1')
    .update(wsKey + WS_MAGIC_GUID)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n',
    ].join('\r\n'),
  );

  const clientId = parsedUrl.searchParams.get('clientId') || `sim_${Date.now()}`;
  let removed = false;
  const conn = new WsConnection(clientId, socket, () => {
    removed = true;
  });
  if (head.length > 0 && !removed) {
    socket.emit('data', head);
  }
  onClient(conn);
  return true;
}
