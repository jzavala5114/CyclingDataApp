import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import pg from "pg";
import { databaseConnections } from "./connectionTls.js";
import { SUPABASE_TLS } from "./databaseTls.js";

// pool.ts itself follows databaseTls.ts's rule. pool.test.ts loads pool.ts with
// no DATABASE_URL, so it cannot see this; here pool.ts is loaded with one that
// points at Supabase (and a TLS setting the rule must drop), in this file's own
// process. Nothing connects: the pool opens connections only when asked.

process.env.DATABASE_URL = "postgresql://postgres.otsxafnmgdlldqkctzgo:pw@aws-0-us-west-2.pooler.supabase.com:5432/postgres?sslmode=disable";
const { pool } = await import("./pool.js");

test("pool.ts hands node-postgres the rule's TLS for Supabase, the URL's own TLS setting dropped", () => {
  const options = pool.options as { ssl?: unknown; connectionString?: string };
  assert.equal(options.ssl, SUPABASE_TLS);
  assert.doesNotMatch(options.connectionString ?? "", /sslmode/);
  assert.match(options.connectionString ?? "", /aws-0-us-west-2\.pooler\.supabase\.com/);
});

test("pool.ts counts every connection it opens, for /health, by its socket: verified, unverified, plain", () => {
  assert.equal(pool.listenerCount("connect"), 1);
  const before = databaseConnections.count();
  const verified = Object.assign(new tls.TLSSocket(new net.Socket()), { authorized: true });
  const unverified = new tls.TLSSocket(new net.Socket());
  try {
    // As pg-pool emits it: a client whose connection holds the socket.
    pool.emit("connect", { connection: { stream: verified } });
    pool.emit("connect", { connection: { stream: unverified } });
    pool.emit("connect", { connection: { stream: new net.Socket() } });
    const after = databaseConnections.count();
    assert.deepEqual(
      { verified: after.verified - before.verified, unverified: after.unverified - before.unverified, plain: after.plain - before.plain },
      { verified: 1, unverified: 1, plain: 1 },
    );
  } finally {
    verified.destroy();
    unverified.destroy();
  }
});

test("pg's client still keeps its socket where the count reads it (connection.stream: an internal a pg upgrade could move)", () => {
  const client = new pg.Client({}) as unknown as { connection?: { stream?: unknown } };
  assert.ok(client.connection?.stream instanceof net.Socket);
});
