import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { beginRebuild, REBUILD_IDLE_LIMIT } from "./rebuildTransaction.js";

// That PostgreSQL really ends an idle rebuild transaction under this limit,
// and only that transaction, is `npm run eval:rebuild-idle`, on a throwaway
// server: these tests cannot reach one.

test("a rebuild opens one transaction, limits how long it may sit idle, then empties the model", async () => {
  const sent: string[] = [];
  await beginRebuild({
    query: async (text: string) => {
      sent.push(text);
      return {};
    },
  });
  assert.deepEqual(sent, [
    "begin",
    "set local idle_in_transaction_session_timeout = '2min'",
    "delete from session_segment_matches",
    "delete from segment_coverage",
    "delete from segment_elevation_buckets",
  ]);
});

test("the idle limit is two minutes, well over the longest wait inside a rebuild", () => {
  // One terrain-height request: a 15s timeout, then 1.1s (demElevation.ts).
  assert.equal(REBUILD_IDLE_LIMIT, "2min");
});

test("rebuild-model and verify-rebuild open their transaction through beginRebuild, and nowhere else", () => {
  // The dry run is only worth anything while it does what the real run does.
  for (const script of ["rebuildModel.ts", "verifyRebuild.ts"]) {
    const source = fs.readFileSync(new URL(`../scripts/${script}`, import.meta.url), "utf8");
    assert.match(source, /await beginRebuild\(client\);/, `${script} does not call beginRebuild`);
    assert.doesNotMatch(source, /query\(\s*["'`]\s*(begin|delete from)/i, `${script} opens or empties the model itself`);
  }
});
