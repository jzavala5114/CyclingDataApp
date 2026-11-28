import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { databaseHost, libpqTls, poolConnection, SUPABASE_TLS } from "./databaseTls.js";
import { SUPABASE_ROOT_CA } from "./supabaseCa.js";

// The rule for how this backend's connections are encrypted (databaseTls.ts).
// The checks that matter most run pg's own ConnectionParameters: the rule's
// output is only right if node-postgres, merging it with the URL and the
// environment as it does, still ends up checking Supabase's certificate.
// eval:tls checks the same against production, on real sockets.

const POOLER = "postgresql://postgres.otsxafnmgdlldqkctzgo:p%40ss@aws-0-us-west-2.pooler.supabase.com:5432/postgres";

/** What node-postgres would use for TLS, given a config, without connecting. */
function sslOf(config: pg.ClientConfig): unknown {
  return (new pg.Client(config) as unknown as { connectionParameters: { ssl: unknown } }).connectionParameters.ssl;
}

test("hosts: Supabase's own, this machine, and nothing that only looks like either", () => {
  for (const host of ["aws-0-us-west-2.pooler.supabase.com", "db.otsxafnmgdlldqkctzgo.supabase.co", "AWS-0-US-WEST-2.POOLER.SUPABASE.COM", "pooler.supabase.com."]) {
    assert.equal(databaseHost(host), "supabase", host);
  }
  for (const host of ["localhost", "127.0.0.1", "::1", "[::1]", "LOCALHOST"]) assert.equal(databaseHost(host), "local", host);
  for (const host of ["evilsupabase.com", "supabase.com.evil.example", "aws-0-us-west-2.pooler.supabase.com.evil.example", "supabase.community", "127.0.0.2", "10.0.0.5", "db.example.com"]) {
    assert.equal(databaseHost(host), "other", host);
  }
});

test("to Supabase: TLS, its root the only one trusted, the certificate and host name checked", () => {
  const { config, host, dropped } = poolConnection(POOLER);
  assert.equal(host, "supabase");
  assert.deepEqual(dropped, []);
  assert.equal(config.connectionString, POOLER, "nothing to drop: the URL is handed on untouched");
  assert.equal(config.ssl, SUPABASE_TLS);
  assert.equal(SUPABASE_TLS.ca, SUPABASE_ROOT_CA);
  assert.equal(SUPABASE_TLS.rejectUnauthorized, true);
  assert.equal("checkServerIdentity" in SUPABASE_TLS, false, "Node's own host name check, unreplaced");
  assert.ok(Object.isFrozen(SUPABASE_TLS), "no script can loosen it in place");
  const ssl = sslOf(config) as { ca?: string; rejectUnauthorized?: boolean };
  assert.equal(ssl.ca, SUPABASE_ROOT_CA, "node-postgres's own merge keeps the root");
  assert.equal(ssl.rejectUnauthorized, true);
});

test("a TLS setting in DATABASE_URL is dropped, since node-postgres would let it override the check", () => {
  for (const query of ["sslmode=no-verify", "sslmode=disable", "ssl=false", "ssl=0", "sslmode=require&uselibpqcompat=true", "sslrootcert=C:/x.crt", "SSLMODE=disable"]) {
    const url = `${POOLER}?${query}&application_name=backend`;
    // The trap this guards: hand pg the URL as it is, with our `ssl`, and the
    // URL's setting wins (sslrootcert's file is even read while parsing, so a
    // missing one throws).
    let lostTheCheck: boolean;
    try {
      const raw = sslOf({ connectionString: url, ssl: SUPABASE_TLS }) as { ca?: string; rejectUnauthorized?: boolean } | false;
      lostTheCheck = raw === false || raw.ca !== SUPABASE_ROOT_CA || raw.rejectUnauthorized !== true;
    } catch {
      lostTheCheck = true;
    }
    if (!/SSLMODE=/.test(query)) assert.ok(lostTheCheck, `${query}: pg no longer lets the URL override ssl; this rule's comment needs updating`);
    const { config, dropped } = poolConnection(url);
    assert.ok(dropped.length > 0, `${query}: nothing dropped`);
    assert.doesNotMatch(config.connectionString!, /ssl|uselibpqcompat/i, query);
    assert.match(config.connectionString!, /application_name=backend/, `${query}: other settings stay`);
    const ssl = sslOf(config) as { ca?: string; rejectUnauthorized?: boolean };
    assert.equal(ssl.ca, SUPABASE_ROOT_CA, query);
    assert.equal(ssl.rejectUnauthorized, true, query);
  }
});

test("libpq's settings in the shell cannot switch it off either", () => {
  const saved = { PGSSLMODE: process.env.PGSSLMODE, PGSSLROOTCERT: process.env.PGSSLROOTCERT };
  try {
    process.env.PGSSLMODE = "disable";
    process.env.PGSSLROOTCERT = "C:/elsewhere.crt";
    const ssl = sslOf(poolConnection(POOLER).config) as { ca?: string; rejectUnauthorized?: boolean };
    assert.equal(ssl.ca, SUPABASE_ROOT_CA);
    assert.equal(ssl.rejectUnauthorized, true);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("this machine's throwaway servers keep what their URL says; anywhere else is refused", () => {
  const standIn = "postgresql://postgres:pw@127.0.0.1:55432/postgres?sslmode=disable";
  assert.deepEqual(poolConnection(standIn), { config: { connectionString: standIn }, host: "local", dropped: [] });
  assert.equal(sslOf(poolConnection(standIn).config), false, "TLS off, as that eval asks");
  assert.deepEqual(poolConnection(undefined, {}), { config: {}, host: "local", dropped: [] }, "nothing set: pg's localhost");
  assert.deepEqual(poolConnection("", {}), { config: {}, host: "local", dropped: [] });
  assert.throws(() => poolConnection("postgresql://u:p@db.example.com:5432/postgres"), /db\.example\.com: a connection goes to Supabase/);
  assert.throws(() => poolConnection("postgresql://u:p@10.0.0.5/postgres?sslmode=verify-full"), /refused/);
  assert.throws(() => poolConnection("postgresql://u:p@evilsupabase.com/postgres"), /refused/);
  assert.throws(() => poolConnection(`${POOLER}?host=db.example.com`), /query sets host/);
  assert.throws(() => poolConnection("postgresql://u:p@127.0.0.1/postgres?hostaddr=10.0.0.5"), /query sets hostaddr/);
  assert.throws(() => poolConnection("mysql://u:p@h/db"), /not postgres/);
  assert.throws(() => poolConnection("postgresql:///db"), /no host/);
  assert.throws(() => poolConnection("not a url"), /not a URL/);
});

test("with no DATABASE_URL, the host PGHOST names is judged by the same rule (the critic's F1)", () => {
  const POOLER_HOST = "aws-0-us-west-2.pooler.supabase.com";
  // The hole it closes: PG* variables alone, as the dashboard lists them, sent
  // node-postgres to Supabase in the clear.
  for (const value of [undefined, ""]) {
    assert.deepEqual(poolConnection(value, { PGHOST: POOLER_HOST }), { config: { ssl: SUPABASE_TLS }, host: "supabase", dropped: [] }, `DATABASE_URL ${JSON.stringify(value)}`);
    assert.deepEqual(poolConnection(value, { PGHOST: ` ${POOLER_HOST.toUpperCase()} ` }).host, "supabase", "spaces and case");
    assert.throws(() => poolConnection(value, { PGHOST: "db.example.com" }), /db\.example\.com: a connection goes to Supabase/);
    assert.throws(() => poolConnection(value, { PGHOST: "evilsupabase.com" }), /refused/);
    assert.deepEqual(poolConnection(value, { PGHOST: "127.0.0.1", PGSSLMODE: "disable" }), { config: {}, host: "local", dropped: [] }, "a stand-in keeps its settings");
    assert.deepEqual(poolConnection(value, { PGHOST: "/var/run/postgresql" }), { config: {}, host: "local", dropped: [] }, "a Unix socket's directory");
  }
  // And node-postgres, reading those same variables itself, ends up checking
  // Supabase's certificate on that host, PGSSLMODE notwithstanding.
  const keys = ["PGHOST", "PGPORT", "PGUSER", "PGSSLMODE"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, { PGHOST: POOLER_HOST, PGPORT: "6543", PGUSER: "postgres.otsxafnmgdlldqkctzgo", PGSSLMODE: "disable" });
    const client = new pg.Client(poolConnection(undefined).config) as unknown as { connectionParameters: { host: string; ssl: { ca?: string; rejectUnauthorized?: boolean } } };
    assert.equal(client.connectionParameters.host, POOLER_HOST);
    assert.equal(client.connectionParameters.ssl.ca, SUPABASE_ROOT_CA);
    assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("libpq follows the same rule: verify-full against the root's file, require at home, refused elsewhere", () => {
  assert.deepEqual(libpqTls("aws-0-us-west-2.pooler.supabase.com", "C:\\t\\root.crt"), { PGSSLMODE: "verify-full", PGSSLROOTCERT: "C:\\t\\root.crt" });
  assert.throws(() => libpqTls("aws-0-us-west-2.pooler.supabase.com", undefined), /needs Supabase's root certificate in a file/);
  assert.deepEqual(libpqTls("127.0.0.1", undefined), { PGSSLMODE: "require" });
  assert.throws(() => libpqTls("db.example.com", "C:\\t\\root.crt"), /refused/);
});
