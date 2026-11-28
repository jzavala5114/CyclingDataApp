import type { ConnectionOptions } from "node:tls";
import { SUPABASE_ROOT_CA } from "./supabaseCa.js";

// How this backend's connections to its database are encrypted: what pool.ts
// hands node-postgres, and what the backup hands pg_dump (backupFormat.ts,
// libpqEnv). Until 2026-11-28 pool.ts set no `ssl` and DATABASE_URL carried no
// `sslmode`, so node-postgres spoke to Supabase in the clear: every query and
// row, GPS fixes included, crossed between Railway and Supabase readable on
// the way (the pooler's SCRAM login kept only the password out of reach). The
// backup encrypted, but checked no certificate (its review's F7).
//
// The rule, by where DATABASE_URL points:
// - Supabase (a host under supabase.com or supabase.co): TLS, the chain
//   checked against Supabase's root alone (supabaseCa.ts), and the host name
//   against the certificate: libpq's verify-full. Any TLS setting in the URL
//   is dropped. node-postgres merges the parsed connection string over the
//   options it is handed (pg 8, ConnectionParameters), so a stray
//   `sslmode=no-verify` there would quietly switch the check off, and a stray
//   `sslmode=disable` the encryption.
// - This machine (localhost, 127.0.0.1, ::1): as the URL and the environment
//   say. The evals' throwaway servers live there, some with TLS off on purpose
//   and one with a self-signed certificate.
// - Anywhere else: refused, rather than sent in the clear or checked against a
//   root that is not its own.
// A `host` or `hostaddr` in the URL's query would send node-postgres somewhere
// other than the host judged here, so those are refused too. With no
// DATABASE_URL (or an empty one, as an unresolved Railway reference gives),
// node-postgres takes its host from PGHOST, else localhost, and its TLS from
// PGSSLMODE: that host is judged by the same rule, so PG* variables copied
// from the dashboard's separate fields cannot connect in the clear either.

export type DatabaseHost = "supabase" | "local" | "other";

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
// What pg-connection-string turns into TLS settings: ssl, sslmode, sslcert,
// sslkey, sslrootcert, uselibpqcompat; sslnegotiation too, which pg reads.
const TLS_SETTING = /^(ssl.*|uselibpqcompat)$/i;
const REDIRECT = /^(host|hostaddr)$/i;

/** Where a database host is, for the rule above. Host names compare case-blind. */
export function databaseHost(hostname: string): DatabaseHost {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (LOCAL.has(host)) return "local";
  if (/(^|\.)supabase\.(com|co)$/.test(host)) return "supabase";
  return "other";
}

/** Supabase's connections: verify-full, with Supabase's root the only one trusted. */
export const SUPABASE_TLS: Readonly<ConnectionOptions> = Object.freeze({ ca: SUPABASE_ROOT_CA, rejectUnauthorized: true });

export interface PoolConnection {
  /** What pool.ts hands node-postgres for the connection. */
  config: { connectionString?: string; ssl?: Readonly<ConnectionOptions> };
  /** Where node-postgres will connect: DATABASE_URL's host, else PGHOST's, else localhost. */
  host: Exclude<DatabaseHost, "other">;
  /** The URL's TLS settings that were dropped (Supabase only). */
  dropped: string[];
}

function databaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL is not a URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error(`DATABASE_URL is ${url.protocol}, not postgres`);
  if (!url.hostname) throw new Error("DATABASE_URL has no host");
  return url;
}

function refuse(hostname: string): Error {
  return new Error(
    `the database is at ${hostname}: a connection goes to Supabase, checked against its root certificate (db/supabaseCa.ts), or to this machine, and anywhere else is refused rather than sent unchecked (db/databaseTls.ts)`,
  );
}

/** pool.ts's connection for DATABASE_URL (or, without one, PGHOST), by the rule above. */
export function poolConnection(value: string | undefined, env: NodeJS.ProcessEnv = process.env): PoolConnection {
  if (!value) {
    const pgHost = env.PGHOST?.trim();
    // No PGHOST is pg's localhost; one starting with "/" is a Unix socket's directory.
    if (!pgHost || pgHost.startsWith("/")) return { config: {}, host: "local", dropped: [] };
    const host = databaseHost(pgHost);
    if (host === "other") throw refuse(pgHost);
    // An explicit `ssl` outranks PGSSLMODE; the rest still comes from PG*.
    return { config: host === "supabase" ? { ssl: SUPABASE_TLS } : {}, host, dropped: [] };
  }
  const url = databaseUrl(value);
  const keys = [...new Set(url.searchParams.keys())];
  const redirect = keys.find((key) => REDIRECT.test(key));
  if (redirect) throw new Error(`DATABASE_URL's query sets ${redirect}, which would send the connection somewhere other than ${url.hostname}`);
  const host = databaseHost(url.hostname);
  if (host === "local") return { config: { connectionString: value }, host, dropped: [] };
  if (host === "other") throw refuse(url.hostname);
  const dropped = keys.filter((key) => TLS_SETTING.test(key));
  for (const key of dropped) url.searchParams.delete(key);
  // The URL untouched when there is nothing to drop: no reason to re-encode it.
  return { config: { connectionString: dropped.length === 0 ? value : url.toString(), ssl: SUPABASE_TLS }, host, dropped };
}

/**
 * libpq's TLS settings for the same rule (pg_dump, psql): verify-full against
 * the root in `rootFile` for Supabase, written there from supabaseCa.ts, since
 * libpq reads a root only from a file; for this machine, TLS required without
 * a check (the backup's eval runs a stand-in with a self-signed certificate).
 */
export function libpqTls(hostname: string, rootFile: string | undefined): Record<string, string> {
  const host = databaseHost(hostname);
  if (host === "local") return { PGSSLMODE: "require" };
  if (host === "other") throw refuse(hostname);
  if (!rootFile) throw new Error("a connection to Supabase through libpq needs Supabase's root certificate in a file (db/supabaseCa.ts)");
  return { PGSSLMODE: "verify-full", PGSSLROOTCERT: rootFile };
}
