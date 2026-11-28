import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { databaseConnections } from "../db/connectionTls.js";
import { health } from "./health.js";

// /health's answer: eval:latency and every deploy check read `builtAt`, and
// eval:tls reads `database` to see a deployed server's connections are TLS.

test("/health says which build answers, and what each database connection was, with no query", () => {
  const body = health("2026-11-28T00:00:00.000Z");
  assert.equal(body.ok, true);
  assert.equal(body.builtAt, "2026-11-28T00:00:00.000Z");
  assert.deepEqual(Object.keys(body.database).sort(), ["plain", "protocols", "unverified", "verified"]);
  const verified = Object.assign(new tls.TLSSocket(new net.Socket()), { authorized: true, getProtocol: () => "TLSv1.3" });
  try {
    databaseConnections.record(verified);
    const after = health("x").database;
    assert.equal(after.verified, body.database.verified + 1, "the count is live, not a copy taken once");
    assert.ok(after.protocols.includes("TLSv1.3"));
  } finally {
    verified.destroy();
  }
});
