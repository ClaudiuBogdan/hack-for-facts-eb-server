/**
 * The private channel of the production access log (owner decision, 5 Dec 2026).
 *
 * The access row of a request whose session the paging hook verified carries the Clerk account
 * ID. That row must never reach stdout or stderr (container logs), so it goes to a pipe only the
 * log launcher reads: the v6 launcher gives the API child a socket on fd 3 and sets
 * `TRANSPARENTA_ACCESS_IDENTITY_FD=3` for that child alone, only when production API access logs
 * are on. The launcher accepts an ID only from this pipe.
 *
 * The channel is nonblocking and bounded: a record over the line bound, a backlog over the buffer
 * bound, or a closed or failed pipe makes `write` answer false, and the caller logs its ordinary
 * ID-free row instead. No record is ever written to both.
 */

import { fstatSync } from 'node:fs';
import { Socket } from 'node:net';

import type { Writable } from 'node:stream';

/** The flag the v6 launcher sets on the API child it gives the private pipe. */
export const ACCESS_IDENTITY_CHANNEL_ENV = 'TRANSPARENTA_ACCESS_IDENTITY_FD';

/** The descriptor of the private pipe, and the flag's only accepted value. */
const CHANNEL_FD = 3;

/** The most one record may take on the pipe, newline included (the launcher's line bound). */
export const ACCESS_IDENTITY_LINE_MAX_BYTES = 4096;

/** The most bytes the channel may hold unsent before rows fall back to the ID-free log. */
export const ACCESS_IDENTITY_BUFFER_MAX_BYTES = 64 * 1024;

export interface AccessIdentityChannel {
  /** Queues one record line; false when the channel is closed, backed up or the line too long. */
  write(record: unknown): boolean;
}

/** The channel over a writable stream (the fd 3 socket, or a test's stream). */
export const accessIdentityChannelOver = (
  stream: Writable,
  onFailure?: () => void
): AccessIdentityChannel => {
  let open = true;
  stream.on('error', () => {
    // EPIPE when the launcher is gone. The error carries no record; rows fall back from now on.
    open = false;
    stream.destroy();
    onFailure?.();
  });
  stream.on('close', () => {
    open = false;
  });
  return {
    write(record) {
      if (!open || stream.destroyed || !stream.writable) return false;
      if (stream.writableLength > ACCESS_IDENTITY_BUFFER_MAX_BYTES) return false;
      const line = `${JSON.stringify(record)}\n`;
      if (Buffer.byteLength(line, 'utf8') > ACCESS_IDENTITY_LINE_MAX_BYTES) return false;
      stream.write(line);
      // A false write return usually means accepted backpressure. An immediate socket error
      // means this row was never queued and can safely fall back without its account ID.
      return stream.errored === null && stream.writable;
    },
  };
};

/** The process's one channel: opened on first use, `null` when the flag is set but it can't be. */
let processChannel: AccessIdentityChannel | null | undefined;

/** Whether the launcher asked for the private channel. */
export const accessIdentityChannelRequested = (): boolean =>
  process.env[ACCESS_IDENTITY_CHANNEL_ENV] === String(CHANNEL_FD);

/**
 * The private channel when the launcher set the flag and fd 3 is the socket it passed; undefined
 * otherwise. A plain Node process has its own internal pipe on fd 3 (libuv), never a socket, so
 * a stray flag without the launcher's pipe opens nothing.
 */
export const openAccessIdentityChannel = (
  onFailure?: () => void
): AccessIdentityChannel | undefined => {
  if (processChannel !== undefined) return processChannel ?? undefined;
  if (!accessIdentityChannelRequested()) return undefined;
  processChannel = null;
  try {
    if (!fstatSync(CHANNEL_FD).isSocket()) return undefined;
    const socket = new Socket({ fd: CHANNEL_FD, readable: false, writable: true });
    // The channel never keeps the process alive: shutdown is the launcher's to observe.
    socket.unref();
    processChannel = accessIdentityChannelOver(socket, onFailure);
  } catch {
    // Not a usable descriptor: rows stay on the ID-free log.
  }
  return processChannel ?? undefined;
};
