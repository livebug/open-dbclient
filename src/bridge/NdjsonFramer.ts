import { Buffer } from 'node:buffer';

/** Largest frame the framer will hold in memory before refusing it. */
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface NdjsonFramerOptions {
  /** Largest single frame or incomplete frame the framer will buffer. Defaults to 16 MiB. */
  readonly maxBytes?: number;
  /**
   * Called once per overflow episode with the number of bytes buffered at the time.
   *
   * Optional because this module is pure: it cannot log through the extension's output channel, and the
   * default behaviour must not throw. Recording the episode and letting the owner decide is the only
   * safe default - see {@link NdjsonFramer.overflowCount}.
   */
  readonly onOverflow?: (pendingBytes: number) => void;
}

/**
 * Splits a byte stream into newline-delimited JSON frames.
 *
 * Kept separate from the RPC channel because it is pure logic with no VS Code or child-process
 * dependency, and because the three things it has to get right are easy to get subtly wrong:
 *
 * 1. **Chunk boundaries do not respect lines or characters.** A chunk can end anywhere, including
 *    in the middle of a UTF-8 sequence. Decoding each chunk independently would turn a CJK table
 *    name into replacement characters the moment it straddles a boundary, so a streaming
 *    {@link TextDecoder} is used and the decode result is concatenated rather than emitted.
 *
 * 2. **A malformed frame must not poison the stream.** Driver output that slips onto stdout, or a
 *    partial write, would otherwise throw out of the read handler and abort handling for every
 *    frame after it. Failures are reported and skipped.
 *
 * 3. **A frame has a size limit.** If the process writes bytes that never reach a newline - a runaway
 *    result, a corrupted stream - the buffer would otherwise grow until the extension host runs out of
 *    memory, and every request waiting on the bridge would hang rather than fail. The frame is refused,
 *    the callback says so, and reading resumes at the next boundary.
 */
export class NdjsonFramer {
  private readonly decoder = new TextDecoder('utf-8');
  private readonly maxBytes: number;
  private readonly onOverflow: (pendingBytes: number) => void;
  private readonly onFrame: (value: unknown, raw: string) => void;
  private readonly onMalformed: (raw: string, error: unknown) => void;
  private buffer = '';
  private bufferedBytes = 0;
  /** True while the tail of a refused frame is being discarded up to the next newline. */
  private discarding = false;
  private overflows = 0;
  private overflowedBytes = 0;

  constructor(
    onFrame: (value: unknown, raw: string) => void,
    onMalformed: (raw: string, error: unknown) => void,
    options: NdjsonFramerOptions = {},
  ) {
    this.onFrame = onFrame;
    this.onMalformed = onMalformed;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_FRAME_BYTES;
    // A default callback that does nothing on purpose: `push` runs inside a stream 'data' handler, and a
    // throw from there escapes as an uncaught exception that takes the extension host down. Callers that
    // can recover - RpcChannel - pass a handler that fails the requests in flight instead.
    this.onOverflow = options.onOverflow ?? (() => undefined);
  }

  /** Feeds raw bytes, emitting each complete frame that becomes available. */
  push(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    this.buffer += text;
    // Counted as text arrives rather than measured on every push: a legitimate large frame arrives in
    // many chunks, and re-measuring the whole buffer each time would be quadratic in its size.
    this.bufferedBytes += Buffer.byteLength(text, 'utf8');

    if (this.discarding) {
      const boundary = this.buffer.indexOf('\n');
      if (boundary < 0) {
        // Still inside the refused frame; keep nothing so the buffer cannot grow again.
        this.buffer = '';
        this.bufferedBytes = 0;
        return;
      }
      this.buffer = this.buffer.slice(boundary + 1);
      this.bufferedBytes = Buffer.byteLength(this.buffer, 'utf8');
      this.discarding = false;
    }

    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const raw = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.bufferedBytes -= Buffer.byteLength(raw, 'utf8') + 1;
      if (this.bufferedBytes < 0) {
        this.bufferedBytes = 0;
      }

      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.trim().length > 0) {
        if (Buffer.byteLength(line, 'utf8') > this.maxBytes) {
          // A complete but oversized frame: its boundary is known, so the frames that follow it in the
          // same chunk are still readable and only this one is refused.
          this.noteOverflow(Buffer.byteLength(line, 'utf8'));
        } else {
          this.deliver(line);
        }
      }
      newline = this.buffer.indexOf('\n');
    }

    if (this.bufferedBytes > this.maxBytes) {
      const pendingBytes = this.bufferedBytes;
      this.buffer = '';
      this.bufferedBytes = 0;
      this.discarding = true;
      this.noteOverflow(pendingBytes);
    }
  }

  /**
   * Drops any partial frame.
   *
   * Called when the underlying stream is replaced - after a bridge restart the leftover bytes belong
   * to a process that no longer exists, and combining them with the new stream would fabricate a
   * frame neither process wrote.
   */
  reset(): void {
    this.buffer = '';
    this.bufferedBytes = 0;
    this.discarding = false;
    this.decoder.decode();
  }

  /** Length of the incomplete trailing frame, useful when diagnosing a hang. */
  get pendingLength(): number {
    return this.buffer.length;
  }

  /** Bytes of the incomplete trailing frame, which is what the size limit is measured in. */
  get pendingBytes(): number {
    return this.bufferedBytes;
  }

  /** How many frames have been refused for exceeding the limit. */
  get overflowCount(): number {
    return this.overflows;
  }

  /** Bytes buffered when the most recent overflow happened. */
  get lastOverflowBytes(): number {
    return this.overflowedBytes;
  }

  private noteOverflow(pendingBytes: number): void {
    this.overflows++;
    this.overflowedBytes = pendingBytes;
    this.onOverflow(pendingBytes);
  }

  private deliver(line: string): void {
    try {
      this.onFrame(JSON.parse(line), line);
    } catch (error) {
      this.onMalformed(line, error);
    }
  }
}
