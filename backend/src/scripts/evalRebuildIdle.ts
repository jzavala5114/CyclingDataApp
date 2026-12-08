// npm run eval:rebuild-idle
//
// Does a rebuild's transaction end itself when nothing is left to end it? On
// 2026-12-08 verify-rebuild's connection to Supabase dropped mid-transaction,
// and the pooler kept the server side open: idle in transaction, holding locks
// on every model table, with nothing to end it (the database's
// idle_in_transaction_session_timeout is 0) until it was terminated by hand.
// beginRebuild (services/rebuildTransaction.ts) now limits how long its
// transaction may sit idle. This eval checks that PostgreSQL honours the limit
// as beginRebuild sets it, on a throwaway server on this PC:
//
//   FIX       a transaction opened by beginRebuild with a 1s limit, then left
//             idle as the orphan was, is ended by the server within the limit
//             plus a margin, and the rows it deleted are all still there;
//   CONTROL   the same transaction opened without the limit is still idle in
//             transaction after the same wait, so the eval can tell the two
//             apart (it would have caught the orphan);
//   NO LEAK   the limit is SET LOCAL: in force inside the transaction, gone
//             after it commits, on the same connection, which the pooler
//             would hand to the next client.
//
// Nothing here reaches production: it loads no .env and refuses to start with
// DATABASE_URL set. About half a minute. Exits 1 if any check fails.

import { pathToFileURL } from "node:url";
import { dropLibpqSettings, toolsDir } from "./backupFormat.js";
import { startThrowaway } from "./throwawayServer.js";
import { beginRebuild } from "../services/rebuildTransaction.js";

const LIMIT = "1s";
const LIMIT_MS = 1000;
const MARGIN_MS = 4000;
const MODEL = ["session_segment_matches", "segment_coverage", "segment_elevation_buckets"];
const ROWS = 3;

async function main(): Promise<boolean> {
  if (process.env.DATABASE_URL !== undefined) throw new Error("DATABASE_URL is set: this eval builds its own database and never reads one from outside");
  dropLibpqSettings(process.env);
  const server = await startThrowaway({ bin: toolsDir(), purpose: "eval", user: "rebuild_idle" });
  const results: Array<{ check: string; wanted: string; got: string; ok: boolean }> = [];
  const record = (check: string, wanted: string, got: string, ok: boolean) => results.push({ check, wanted, got, ok });
  try {
    console.log(`a throwaway PostgreSQL in ${server.work}, on 127.0.0.1:${server.port}\n`);
    process.env.DATABASE_URL = server.url;
    const { pool } = await import("../db/pool.js");
    try {
      const where = await pool.query<{ dir: string }>("select current_setting('data_directory') as dir");
      if (where.rows[0]!.dir.replace(/\\/g, "/").toLowerCase() !== server.data.replace(/\\/g, "/").toLowerCase()) {
        throw new Error("connected to a database that is not the throwaway");
      }
      for (const table of MODEL) {
        await pool.query(`create table ${table} (id int primary key)`);
        await pool.query(`insert into ${table} select generate_series(1, ${ROWS})`);
      }
      // One literal statement, so eval:query-types' census can read and check it.
      const rowsLeft = async () => {
        const { rows } = await pool.query<{ matches: number; coverage: number; buckets: number }>(
          `select (select count(*) from session_segment_matches)::int as matches,
                  (select count(*) from segment_coverage)::int as coverage,
                  (select count(*) from segment_elevation_buckets)::int as buckets`,
        );
        return `${rows[0]!.matches}/${rows[0]!.coverage}/${rows[0]!.buckets}`;
      };
      const stateOf = async (pid: number) =>
        (await pool.query<{ state: string }>("select state from pg_stat_activity where pid = $1", [pid])).rows[0]?.state ?? "gone";

      // FIX: beginRebuild's transaction, then silence, as when the client is gone.
      const fix = await pool.connect();
      let fixError = "";
      fix.on("error", (err: Error) => (fixError = err.message));
      await beginRebuild(fix, LIMIT);
      const inForce = (await fix.query<{ v: string }>("select current_setting('idle_in_transaction_session_timeout') as v")).rows[0]!.v;
      const fixPid = (await fix.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      const idleSince = Date.now();
      let endedAfter = -1;
      while (Date.now() - idleSince < LIMIT_MS + MARGIN_MS) {
        if ((await stateOf(fixPid)) === "gone") {
          endedAfter = Date.now() - idleSince;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      fix.release(true);
      record("FIX: limit in force inside the transaction", LIMIT, inForce, inForce === LIMIT);
      record(
        "FIX: the server ends the idle transaction",
        `within ${(LIMIT_MS + MARGIN_MS) / 1000}s`,
        endedAfter < 0 ? "still open" : `after ${(endedAfter / 1000).toFixed(1)}s${fixError ? ` (${fixError.slice(0, 60)})` : ""}`,
        endedAfter >= 0,
      );
      const afterFix = await rowsLeft();
      record("FIX: its deletes rolled back", `${ROWS}/${ROWS}/${ROWS} rows`, `${afterFix} rows`, afterFix === `${ROWS}/${ROWS}/${ROWS}`);

      // CONTROL: the old opening, without the limit, and the same wait.
      const control = await pool.connect();
      await control.query("begin");
      for (const table of MODEL) await control.query(`delete from ${table}`);
      const controlPid = (await control.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      await new Promise((r) => setTimeout(r, LIMIT_MS + MARGIN_MS));
      const controlState = await stateOf(controlPid);
      await control.query("rollback");
      control.release();
      record("CONTROL: without the limit it stays open", "idle in transaction", controlState, controlState === "idle in transaction");

      const afterAll = await rowsLeft();
      record("every row still there after both", `${ROWS}/${ROWS}/${ROWS} rows`, `${afterAll} rows`, afterAll === `${ROWS}/${ROWS}/${ROWS}`);

      // NO LEAK: the limit ends with its transaction, on the same connection,
      // even one that commits, as a real rebuild does: a plain SET would also
      // be undone by a rollback, but would outlive a commit. Last, because the
      // commit empties the tables.
      const leak = await pool.connect();
      await beginRebuild(leak, LIMIT);
      await leak.query("commit");
      const after = (await leak.query<{ v: string }>("select current_setting('idle_in_transaction_session_timeout') as v")).rows[0]!.v;
      leak.release();
      record("NO LEAK: after a committed rebuild, same connection", "0", after, after === "0");
    } finally {
      await pool.end();
    }
  } finally {
    const problems = await server.stop();
    for (const p of problems) console.error(`stopping the throwaway: ${p}`);
  }
  console.table(results.map(({ check, wanted, got, ok }) => ({ check, wanted, got, verdict: ok ? "ok" : "FAIL" })));
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `\nFAIL: ${failed.length} check(s)` : "\nPASS");
  return failed.length === 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (ok) => {
      if (!ok) process.exitCode = 1;
    },
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
