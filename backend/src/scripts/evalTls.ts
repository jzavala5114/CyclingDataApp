// npm run eval:tls
//
// Whether this backend's connections to Supabase are encrypted, and checked:
// the certificate chain against Supabase's root (db/supabaseCa.ts) and the
// host name against the certificate. db/databaseTls.ts is the rule and the
// gate tests check the settings it hands node-postgres and libpq; this checks
// the connections those settings make, against production. Until 2026-11-28
// the server's were not encrypted at all (pool.ts set no `ssl`).
//
// Reads only: TLS handshakes, `select 1` through pool.ts and through psql,
// and GET /health. In order:
//   pool        pool.ts's own connection (the server's, every script's) is TLS,
//               verified, and its chain ends at the pinned root
//   reference   a handshake built here, without pg or pool.ts, trusting only
//               the pinned root, is verified too
//   no pin      pool.ts's TLS settings with the pin taken out (Node's own
//               store) are refused: the pin is what verifies
//   wrong name  pool.ts's TLS settings with another host name are refused:
//               the name is checked
//   libpq       pg_dump's way (backupFormat.ts libpqEnv: verify-full, the
//               root in a file) connects, through psql
//   libpq root  ...and refuses a different root
//   libpq name  ...and refuses the pooler's address in place of its name
//   expiry      the pinned root and the chain the pooler sends are more than
//               30 days from expiring (a note from a year out)
//   deployed    the deployed server's /health counts every connection it
//               opened as verified, none plain or unverified (a server built
//               before this check reports nothing, and fails it)
// Exits 1 if any check fails. Never run it while a deploy is rolling out
// (context/session.md, "Never send traffic to a deploying container").
import "dotenv/config";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import dns from "node:dns/promises";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { socketTls } from "../db/connectionTls.js";
import { databaseHost, SUPABASE_TLS } from "../db/databaseTls.js";
import { SUPABASE_ROOT_CA, SUPABASE_ROOT_CA_SHA256 } from "../db/supabaseCa.js";
import { childEnv, dropLibpqSettings, exe, libpqEnv, toolsDir } from "./backupFormat.js";

const DAY = 86_400_000;
const FAIL_WITHIN_DAYS = 30;
const NOTE_WITHIN_DAYS = 365;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
const checks: Check[] = [];
const notes: string[] = [];
const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

/** A certificate chain, leaf first, as Node hands it (each links to its issuer; a root to itself). */
function chainOf(leaf: tls.DetailedPeerCertificate): tls.DetailedPeerCertificate[] {
  const chain: tls.DetailedPeerCertificate[] = [];
  let cert: tls.DetailedPeerCertificate | undefined = leaf;
  while (cert && cert.fingerprint256 && !chain.includes(cert)) {
    chain.push(cert);
    cert = cert.issuerCertificate === cert ? undefined : cert.issuerCertificate;
  }
  return chain;
}

const describe = (chain: tls.DetailedPeerCertificate[]) => chain.map((c) => `${c.subject.CN} (to ${new Date(c.valid_to).toISOString().slice(0, 10)})`).join(" <- ");

/**
 * A TLS handshake with a PostgreSQL server, written here rather than taken from
 * pg or pool.ts, so it can stand as the reference: the SSLRequest message, the
 * server's one-byte yes, then TLS with exactly the options given. Resolves on a
 * handshake that passed; rejects with Node's error when the check refuses it.
 */
async function handshake(host: string, port: number, options: tls.ConnectionOptions): Promise<{ authorized: boolean; protocol: string | null; chain: tls.DetailedPeerCertificate[] }> {
  const socket = net.connect({ host, port });
  socket.setTimeout(15_000, () => socket.destroy(new Error("timed out")));
  try {
    await once(socket, "connect");
    const request = Buffer.alloc(8);
    request.writeInt32BE(8, 0);
    request.writeInt32BE(80877103, 4);
    socket.write(request);
    const [answer] = (await once(socket, "data")) as [Buffer];
    if (answer[0] !== 0x53) throw new Error(`the server answered ${JSON.stringify(String.fromCharCode(answer[0] ?? 0))} to SSLRequest, not S`);
    const secure = tls.connect({ socket, servername: host, ...options });
    try {
      await once(secure, "secureConnect");
      return { authorized: secure.authorized, protocol: secure.getProtocol(), chain: chainOf(secure.getPeerCertificate(true)) };
    } finally {
      secure.destroy();
    }
  } finally {
    socket.destroy();
  }
}

/** The error a refused handshake gave, or null when it was not refused. */
async function refusal(host: string, port: number, options: tls.ConnectionOptions): Promise<string | null> {
  try {
    await handshake(host, port, options);
    return null;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return `${e.code ?? "error"}: ${e.message}`;
  }
}

function psql(env: NodeJS.ProcessEnv): { status: number | null; out: string; err: string } {
  const tool = path.join(toolsDir(), exe("psql"));
  if (!fs.existsSync(tool)) throw new Error(`${tool} not found: PostgreSQL 17's tools go in ${toolsDir()} (README, "Backups"), or set PG_BIN`);
  const r = spawnSync(tool, ["-X", "-A", "-t", "-c", "select 1"], { env, encoding: "utf8", timeout: 60_000, windowsHide: true });
  return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
}

async function main(): Promise<boolean> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set (backend/.env)");
  const url = new URL(databaseUrl);
  if (databaseHost(url.hostname) !== "supabase") throw new Error(`DATABASE_URL points at ${url.hostname}: this eval judges the connection to Supabase`);
  const host = url.hostname;
  const port = Number(url.port || 5432);
  const base = process.env.API_BASE_URL ?? "https://cyclingdataapp-backend-production.up.railway.app";
  // The shell's PG* settings must not be what makes a check pass.
  dropLibpqSettings(process.env);
  console.log(`eval:tls, read-only, against ${host}:${port} and ${base}\n`);

  // pool: what the server and every script actually get.
  const { pool } = await import("../db/pool.js");
  try {
    const client = await pool.connect();
    try {
      await client.query("select 1");
      const stream = client.connection.stream;
      const state = socketTls(stream);
      const chain = stream instanceof tls.TLSSocket ? chainOf(stream.getPeerCertificate(true)) : [];
      const root = chain.at(-1);
      check(
        "pool: pool.ts's connection is TLS, its chain verified up to Supabase's pinned root and its host name checked",
        state.encrypted && state.verified && root?.fingerprint256 === SUPABASE_ROOT_CA_SHA256,
        `encrypted ${state.encrypted}, verified ${state.verified}, ${state.protocol ?? "no protocol"}; chain ${describe(chain) || "none"}; root ${root?.fingerprint256 ?? "none"}`,
      );
      if (state.encrypted) console.log(`pool.ts's connection: ${state.protocol}, ${describe(chain)}`);
    } finally {
      client.release();
    }
  } catch (err) {
    check("pool: pool.ts's connection is TLS, its chain verified up to Supabase's pinned root and its host name checked", false, err instanceof Error ? err.message : String(err));
  } finally {
    await pool.end();
  }

  // reference: the same, without pg.
  let poolerChain: tls.DetailedPeerCertificate[] = [];
  try {
    const result = await handshake(host, port, { ca: SUPABASE_ROOT_CA });
    poolerChain = result.chain;
    check(
      "reference: a handshake written without pg, trusting only the pinned root, verifies the pooler",
      result.authorized && result.chain.at(-1)?.fingerprint256 === SUPABASE_ROOT_CA_SHA256,
      `${result.protocol}; ${describe(result.chain)}`,
    );
  } catch (err) {
    check("reference: a handshake written without pg, trusting only the pinned root, verifies the pooler", false, err instanceof Error ? err.message : String(err));
  }

  // no pin, wrong name: pool.ts's own settings, each with one thing changed,
  // must be refused. Built from SUPABASE_TLS, so a loosened setting there
  // (rejectUnauthorized off, say) shows up here as an accepted connection.
  const noPin: tls.ConnectionOptions = { ...SUPABASE_TLS };
  delete noPin.ca;
  const unpinned = await refusal(host, port, noPin);
  check(
    "no pin: pool.ts's TLS settings without the pinned root (Node's own trust store) are refused",
    unpinned !== null && /SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(unpinned),
    unpinned ?? "the connection was accepted",
  );
  const misnamed = await refusal(host, port, { ...SUPABASE_TLS, servername: "db.example.com" });
  check(
    "wrong name: pool.ts's TLS settings asked for another host name (db.example.com) are refused",
    misnamed !== null && /ERR_TLS_CERT_ALTNAME_INVALID/.test(misnamed),
    misnamed ?? "the connection was accepted",
  );

  // libpq: pg_dump's settings, through psql.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyclingdataapp-eval-tls-"));
  try {
    const rootFile = path.join(dir, "supabase-root-2021.crt");
    fs.writeFileSync(rootFile, SUPABASE_ROOT_CA);
    const env = libpqEnv(databaseUrl, rootFile);
    const good = psql(childEnv(process.env, env));
    check("libpq: pg_dump's settings (verify-full, the root's file) connect through psql", good.status === 0 && good.out === "1", `exit ${good.status}; ${good.out || good.err}`);

    const otherRoot = path.join(dir, "another-root.crt");
    fs.writeFileSync(otherRoot, tls.rootCertificates[0]!);
    const wrongRoot = psql(childEnv(process.env, libpqEnv(databaseUrl, otherRoot)));
    check(
      "libpq root: pg_dump's settings with another root in the file are refused",
      wrongRoot.status !== 0 && /certificate verify failed/i.test(wrongRoot.err),
      `exit ${wrongRoot.status}; ${wrongRoot.err.split("\n")[0] || wrongRoot.out}`,
    );

    const { address } = await dns.lookup(host, { family: 4 });
    const byAddress = psql(childEnv(process.env, { ...env, PGHOST: address }));
    check(
      `libpq name: pg_dump's settings at the pooler's address (${address}) in place of its name are refused`,
      byAddress.status !== 0 && /does not match host name|certificate/i.test(byAddress.err),
      `exit ${byAddress.status}; ${byAddress.err.split("\n")[0] || byAddress.out}`,
    );
  } catch (err) {
    check("libpq: pg_dump's settings could be tried", false, err instanceof Error ? err.message : String(err));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // expiry: the pinned root, and what the pooler sends.
  const now = Date.now();
  const dated = [
    { name: "the pinned root", until: Date.parse(new X509Certificate(SUPABASE_ROOT_CA).validTo) },
    ...poolerChain.map((c) => ({ name: c.subject.CN ?? "a certificate", until: Date.parse(c.valid_to) })),
  ];
  const daysLeft = dated.map((d) => ({ ...d, days: Math.floor((d.until - now) / DAY) }));
  const soonest = daysLeft.reduce((a, b) => (b.days < a.days ? b : a));
  check(
    `expiry: the pinned root and the pooler's chain are more than ${FAIL_WITHIN_DAYS} days from expiring`,
    poolerChain.length > 0 && soonest.days > FAIL_WITHIN_DAYS,
    daysLeft.map((d) => `${d.name}: ${d.days} days`).join("; "),
  );
  for (const d of daysLeft) {
    if (d.days <= NOTE_WITHIN_DAYS) notes.push(`${d.name} expires in ${d.days} days: db/supabaseCa.ts says what to do`);
  }

  // deployed: what the running server's pool reports.
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(20_000) });
    const body = (await res.json()) as { builtAt?: string; database?: { verified: number; unverified: number; plain: number; protocols: string[] } };
    const db = body.database;
    check(
      "deployed: the server's /health counts every database connection it opened as verified, none plain or unverified",
      res.ok && db !== undefined && db.verified > 0 && db.unverified === 0 && db.plain === 0,
      db === undefined
        ? `builtAt ${body.builtAt}: no connection count, so a build from before this check is answering`
        : `builtAt ${body.builtAt}: verified ${db.verified}, unverified ${db.unverified}, plain ${db.plain} (${db.protocols.join(", ") || "no TLS"})`,
    );
  } catch (err) {
    check("deployed: the server's /health counts every database connection it opened as verified, none plain or unverified", false, err instanceof Error ? err.message : String(err));
  }

  for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}\n      ${c.detail}`);
  for (const note of notes) console.log(`\nnote  ${note}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${checks.length - failed} of ${checks.length} checks passed`);
  return failed === 0;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
