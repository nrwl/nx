import { Duplex } from 'stream';

/**
 * Stands in for a client's socket inside the JS host, so the TS server's
 * handlers run unchanged. Writes go back to the Rust daemon, which owns the
 * real socket.
 */
export class ClientConnection extends Duplex {
  constructor(
    readonly id: number,
    private readonly send: (
      data: Buffer,
      callback: (error?: Error | null) => void
    ) => void,
    private readonly close: () => void
  ) {
    super();
  }

  override _read() {}

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ) {
    this.send(chunk, callback);
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void
  ) {
    this.close();
    callback(error);
  }
}
