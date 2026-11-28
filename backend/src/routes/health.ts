import { databaseConnections, type TlsCount } from "../db/connectionTls.js";

// GET /health's answer. `builtAt` says which build is answering (index.ts says
// why that matters during a rollout). `database` counts the connections the
// pool has opened since the server started, by what their sockets were
// (db/connectionTls.ts): `verified` is TLS with Supabase's certificate checked,
// and `unverified` and `plain` should stay 0. No query: it reports what the
// pool already did, so /health answers even when the database cannot.
export interface Health {
  ok: true;
  builtAt: string;
  database: TlsCount;
}

export function health(builtAt: string): Health {
  return { ok: true, builtAt, database: databaseConnections.count() };
}
