import { test } from "node:test";
import assert from "node:assert/strict";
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

test("pool.ts counts every connection it opens, for /health", () => {
  assert.equal(pool.listenerCount("connect"), 1);
});
