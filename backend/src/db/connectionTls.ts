import { TLSSocket } from "node:tls";

// What each connection to the database turned out to be, read from its socket
// rather than from the settings that asked for it: pool.ts records every
// connection the pool opens, and /health reports the tally. Settings can be
// overridden on the way (databaseTls.ts says how), so only the socket is
// evidence. It is also the one way to see from outside that a deploy runs with
// TLS: Railway's logs need its CLI, /health does not.

export interface SocketTls {
  /** A TLS socket: the bytes are encrypted. */
  encrypted: boolean;
  /** Its certificate chain and host name passed the check (TLSSocket.authorized). */
  verified: boolean;
  /** "TLSv1.3", say; null when not encrypted or not connected. */
  protocol: string | null;
}

/** A connection's socket (a pg client's `connection.stream`), read for TLS. */
export function socketTls(socket: unknown): SocketTls {
  if (!(socket instanceof TLSSocket)) return { encrypted: false, verified: false, protocol: null };
  return { encrypted: true, verified: socket.authorized, protocol: socket.getProtocol() ?? null };
}

export interface TlsCount {
  verified: number;
  unverified: number;
  plain: number;
  protocols: string[];
}

/** A running count of connections by what their sockets were. */
export class TlsTally {
  private readonly counts = { verified: 0, unverified: 0, plain: 0 };
  private readonly protocols = new Set<string>();

  record(socket: unknown): SocketTls {
    const tls = socketTls(socket);
    if (!tls.encrypted) this.counts.plain += 1;
    else if (tls.verified) this.counts.verified += 1;
    else this.counts.unverified += 1;
    if (tls.protocol) this.protocols.add(tls.protocol);
    return tls;
  }

  count(): TlsCount {
    return { ...this.counts, protocols: [...this.protocols].sort() };
  }
}

/** Every connection the server's pool has opened since it started. */
export const databaseConnections = new TlsTally();
