import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { socketTls, TlsTally } from "./connectionTls.js";

// Reading a connection's socket for TLS, and the count /health reports. A
// real, verified TLS socket to Supabase is eval:tls's to show.

test("a plain socket, or none, is not encrypted", () => {
  assert.deepEqual(socketTls(new net.Socket()), { encrypted: false, verified: false, protocol: null });
  assert.deepEqual(socketTls(undefined), { encrypted: false, verified: false, protocol: null });
  assert.deepEqual(socketTls({ authorized: true, encrypted: true }), { encrypted: false, verified: false, protocol: null }, "only a TLSSocket counts");
});

test("a TLS socket whose certificate was never checked is encrypted, not verified", () => {
  const socket = new tls.TLSSocket(new net.Socket());
  try {
    // (Node names a protocol even before a handshake, so that is not asserted.)
    const { encrypted, verified } = socketTls(socket);
    assert.deepEqual({ encrypted, verified }, { encrypted: true, verified: false });
  } finally {
    socket.destroy();
  }
});

test("the tally counts each kind and the protocols seen", () => {
  const tally = new TlsTally();
  assert.deepEqual(tally.count(), { verified: 0, unverified: 0, plain: 0, protocols: [] });
  const verified = Object.assign(new tls.TLSSocket(new net.Socket()), { authorized: true, getProtocol: () => "TLSv1.3" });
  const unverified = new tls.TLSSocket(new net.Socket());
  try {
    assert.deepEqual(tally.record(verified), { encrypted: true, verified: true, protocol: "TLSv1.3" });
    tally.record(verified);
    tally.record(unverified);
    tally.record(new net.Socket());
    assert.deepEqual(tally.count(), { verified: 2, unverified: 1, plain: 1, protocols: ["TLSv1.3"] });
  } finally {
    verified.destroy();
    unverified.destroy();
  }
});
