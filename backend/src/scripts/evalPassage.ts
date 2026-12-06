import "dotenv/config";
import { pathToFileURL } from "node:url";
import { pool } from "../db/pool.js";
import { loadSessionVerdicts, isUsable } from "../services/usableSessions.js";
import { RETRACE_M } from "../services/segmentPasses.js";
import { loadRideContext, traceSession, type DrawnRun } from "./traceOutAndBack.js";
import { byVerdict, evidenceFor, type LineEvidence, type SessionBuf } from "./enumerateHeadingLines.js";
import { judgeAdmitted, type RunVerdict } from "./evalTraversalGate.js";
import type { SessionSample } from "../types/index.js";

// Does the passage rule (services/passageRule.ts) only add ground that was
// ridden? Every usable ride is replayed twice through traceSession, the gate
// alone and the gate with the passage rule, and what the rule adds is judged
// by eval:gate's witness: `findPasses` at RETRACE_M = 15m, which reads
// projection and the clock and never the rule, so it cannot agree with the rule
// by construction.
//
// FAIL when any of these holds:
//   - ride 91, the case the rule was built for, does not come out as measured:
//     Costilla #29808 and Weber-south #10248 kept, Weber-north #8098 refused;
//   - a run or a line the gate draws on its own is not drawn with the rule;
//   - the witness denies a run the rule keeps (a pass that long would have been
//     seen);
//   - the witness calls a new line a phantom and it is not in KNOWN_TURNS.
// "Unjudgeable" runs and "next door" lines are reported, not failed: the first
// is the witness's floor, the second is duplicate paint on a neighbour, the
// cost the gate's 25m/70% was kept for.
//
// Read-only. Every query is a select.
//
//   npm run eval:passage
//   npm run eval:passage -- --lines        # name every new line

/** Lines the witness calls phantom that inspection showed were ridden turns.
 * Each needs its evidence here; a new phantom fails until someone looks. */
export const KNOWN_TURNS = new Map<string, string>([
  [
    "28611|forward",
    "Costilla #28611 (18m), rides 14 and 29, inspected 2026-12-06: Wahsatch #9270 kept, then #28611 " +
      "(11m, 3-4 fixes), then Costilla #28612, #28613 and #5168 kept eastbound, each within 2s. The " +
      "witness cannot see 15m on an 18m piece entered at a corner.",
  ],
]);

const REFERENCE = { sessionId: 91, kept: [29808, 10248], refused: [8098] };

/** Lines the witness found to be real ground the gate alone never draws, when
 * the rule was measured (2026-12-06). They are the rule's payoff: a change that
 * stops drawing one of them has lost ground someone rode. */
export const EXPECTED_REAL = new Map<string, string>([
  ["29808|forward", "Costilla, ride 91: the turn the rule was built for"],
  ["25830|forward", "Chamberlain, ride 82: back over the piece after turning round just past it"],
  ["18200|forward", "North Wahsatch, ride 15"],
]);

const runId = (r: DrawnRun) => `${r.sessionId}|${r.segmentId}|${r.direction}|${r.startedMs}|${r.endedMs}`;
const metres = (n: number) => Math.round(n);

async function main(): Promise<void> {
  const listLines = process.argv.includes("--lines");
  const client = await pool.connect();
  await client.query("set statement_timeout = '15min'");
  const usable = (await loadSessionVerdicts(client)).filter(isUsable);
  console.log(`eval:passage over ${usable.length} usable rides, witness ${RETRACE_M}m\n`);

  const bufs: SessionBuf[] = [];
  const lengths = new Map<number, number>();
  const names = new Map<number, string>();
  const added: Array<{ run: DrawnRun; verdict: RunVerdict }> = [];
  const lostRuns: DrawnRun[] = [];
  let reference: DrawnRun[] | null = null;
  let done = 0;

  for (const session of usable) {
    const { samples, segments } = await loadRideContext(client, session.id);
    if (!samples.length) continue;
    for (const s of segments) {
      lengths.set(s.id, s.lengthM);
      names.set(s.id, s.streetName ?? s.kind);
    }
    const gateAlone = traceSession(session.id, samples, segments, { minPassM: RETRACE_M, passage: false });
    const shipped = traceSession(session.id, samples, segments, { minPassM: RETRACE_M });
    const before = new Set(gateAlone.runs.map(runId));
    const after = new Set(shipped.runs.map(runId));
    const mine = shipped.runs.filter((r) => !before.has(runId(r)));
    for (const run of mine) added.push({ run, verdict: judgeAdmitted(run, gateAlone.passes, RETRACE_M) });
    lostRuns.push(...gateAlone.runs.filter((r) => !after.has(runId(r))));
    if (session.id === REFERENCE.sessionId) reference = mine;
    bufs.push({
      sessionId: session.id,
      fixTimes: (samples as SessionSample[]).map((s) => ({ id: s.id, atMs: Date.parse(s.recordedAt as unknown as string) })),
      device: { drawn: gateAlone.drawn, runs: gateAlone.runs, passes: gateAlone.passes, drawnFix: gateAlone.drawnFix },
      derived: { drawn: shipped.drawn, runs: shipped.runs, passes: gateAlone.passes, drawnFix: shipped.drawnFix },
    });
    if (++done % 10 === 0) console.log(`  ${done}/${usable.length} rides`);
  }

  const failures: string[] = [];
  const refIds = (reference ?? []).map((r) => r.segmentId);
  const refOk =
    reference !== null &&
    REFERENCE.kept.every((id) => refIds.includes(id)) &&
    REFERENCE.refused.every((id) => !refIds.includes(id));
  console.log(
    `\nREFERENCE, ride ${REFERENCE.sessionId}: ${reference === null ? "not among the usable rides" : `kept ${refIds.map((id) => `#${id}`).join(", ") || "nothing"}`}` +
      `   ${refOk ? "OK" : `FAIL: wanted ${REFERENCE.kept.map((id) => `#${id}`).join(" and ")} kept, ${REFERENCE.refused.map((id) => `#${id}`).join(", ")} refused`}`,
  );
  if (!refOk) failures.push(`ride ${REFERENCE.sessionId} did not come out as measured`);

  const of = (v: RunVerdict) => added.filter((a) => a.verdict === v);
  const tally = (list: Array<{ run: DrawnRun }>) => `${list.length} (${metres(list.reduce((n, a) => n + a.run.coveredM, 0))}m)`;
  console.log(`\nRUNS the rule adds, judged by the witness`);
  console.table([{
    added: tally(added), witnessed: tally(of("witnessed")), denied: tally(of("denied")), unjudgeable: tally(of("unjudgeable")),
    "gate runs lost": tally(lostRuns.map((run) => ({ run }))),
  }]);
  if (of("denied").length) failures.push(`${of("denied").length} added run(s) denied by the witness`);
  if (lostRuns.length) failures.push(`${lostRuns.length} run(s) the gate draws are no longer drawn`);

  const gained = evidenceFor(bufs, "derived", lengths, RETRACE_M);
  const lost = evidenceFor(bufs, "device", lengths, RETRACE_M);
  const by = byVerdict(gained);
  const pick = (v: Parameters<typeof by.get>[0]) => by.get(v) ?? [];
  const lines = (list: LineEvidence[]) => `${list.length} (${metres(list.reduce((n, e) => n + e.coveredM, 0))}m)`;
  console.log(`LINES the rule draws that the gate alone draws in no ride`);
  console.table([{
    new: gained.size, "real ground": lines(pick("real-loss")), "next door": lines(pick("next-door")),
    phantom: lines(pick("phantom")), "no witness": lines(pick("no-witness")), "lines lost": lost.size,
  }]);
  const unknownPhantoms = pick("phantom").filter((e) => !KNOWN_TURNS.has(e.key));
  for (const e of pick("phantom")) {
    const known = KNOWN_TURNS.get(e.key);
    console.log(`  phantom ${e.key} ${names.get(Number(e.key.split("|")[0])) ?? "?"}: ${known ? `known turn. ${known}` : "NOT INSPECTED"}`);
  }
  if (unknownPhantoms.length) failures.push(`${unknownPhantoms.length} phantom line(s) nobody has inspected: ${unknownPhantoms.map((e) => e.key).join(", ")}`);
  const missing = [...EXPECTED_REAL].filter(([key]) => !gained.has(key));
  console.log(
    `  expected real ground: ${EXPECTED_REAL.size - missing.length} of ${EXPECTED_REAL.size} drawn` +
      (missing.length ? `; MISSING ${missing.map(([k, why]) => `${k} (${why})`).join("; ")}` : ""),
  );
  if (missing.length) failures.push(`${missing.length} line(s) of real ground the rule was measured to draw are not drawn`);
  if (lost.size) failures.push(`${lost.size} line(s) the gate draws are lost`);

  if (listLines) {
    for (const [verdict, list] of byVerdict(gained)) {
      for (const e of list) {
        const id = Number(e.key.split("|")[0]);
        console.log(
          `    ${verdict.padEnd(10)} #${String(id).padStart(6)} ${e.key.split("|")[1]!.padEnd(8)} ` +
            `${(names.get(id) ?? "?").slice(0, 26).padEnd(26)} len ${String(metres(lengths.get(id) ?? 0)).padStart(4)}m ` +
            `drew ${String(metres(e.coveredM)).padStart(3)}m  rides ${e.sessions.join(",")}`,
        );
      }
    }
  }

  console.log(failures.length ? `\nFAIL\n${failures.map((f) => `  - ${f}`).join("\n")}` : `\nPASS`);
  client.release();
  await pool.end();
  if (failures.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
