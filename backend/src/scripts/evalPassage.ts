import "dotenv/config";
import { pathToFileURL } from "node:url";
import { pool } from "../db/pool.js";
import { loadSessionVerdicts, isUsable } from "../services/usableSessions.js";
import { RETRACE_M } from "../services/segmentPasses.js";
import { loadRideContext, traceSession, type DrawnRun } from "./traceOutAndBack.js";
import { byVerdict, evidenceFor, type LineEvidence, type SessionBuf } from "./enumerateHeadingLines.js";
import { judgeAdmitted, type RunVerdict } from "./evalTraversalGate.js";
import { buildEndAdjacency, ENDPOINT_SNAP_M } from "../services/segmentMatcher.js";
import { pieceEnds } from "../services/passageRule.js";
import type { Segment, SessionSample } from "../types/index.js";

// Does the passage rule (services/passageRule.ts) only add ground that was
// ridden? Every usable ride is replayed twice through traceSession, the gate
// alone and the gate with the passage rule, and what the rule adds is judged
// by eval:gate's witness: `findPasses` at RETRACE_M = 15m, which reads
// projection and the clock and never the rule, so it cannot agree with the rule
// by construction.
//
// FAIL when any of these holds:
//   - ride 91, the case the rule was built for, does not come out as measured:
//     Costilla #29808, Weber-south #10248 and South Nevada #21993 kept,
//     Weber-north #8098 refused;
//   - in any ride's network, the rule and the matcher's buildEndAdjacency
//     disagree on which pieces meet (ENDS: the rule mirrors the matcher's
//     capped-run slicing, see pieceEnds);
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

// South Nevada #21993 (22.9m of 45) is the third run the rule keeps on ride
// 91, and the one that needs a connector run against its digitised way.
const REFERENCE = { sessionId: 91, kept: [29808, 10248, 21993], refused: [8098] };

/** Where the rule and the matcher's buildEndAdjacency disagree about which
 * pieces meet, end by end, in one ride's network. The rule mirrors the
 * matcher's slicing (pieceEnds), so any disagreement is drift. The pieces of a
 * closed way cut at two nodes are left out on both sides: the matcher keys a
 * family by way and node pair in either order and so joins its two runs, which
 * the rule keeps apart on purpose. */
export function endsDisagree(segments: readonly Segment[]): { compared: number; leftOut: number; disagree: string[] } {
  const ends = pieceEnds(segments);
  const atNode = new Map<string, number[]>();
  for (const s of segments) {
    const { start, end } = ends.get(s.id)!;
    for (const node of new Set([start, end])) {
      const ids = atNode.get(node);
      if (ids) ids.push(s.id);
      else atNode.set(node, [s.id]);
    }
  }
  const pairOf = (s: Segment) => `${s.osmWayId}|${[String(s.startNodeId), String(s.endNodeId)].sort().join("|")}`;
  const ways = new Map<string, Set<string>>();
  for (const s of segments) {
    const seen = ways.get(pairOf(s));
    if (seen) seen.add(`${s.startNodeId}>${s.endNodeId}`);
    else ways.set(pairOf(s), new Set([`${s.startNodeId}>${s.endNodeId}`]));
  }
  const closed = new Set(segments.filter((s) => ways.get(pairOf(s))!.size > 1).map((s) => s.id));
  const matcher = buildEndAdjacency([...segments], ENDPOINT_SNAP_M);
  const list = (ids: Iterable<number>) => [...ids].filter((id) => !closed.has(id)).sort((a, b) => a - b).join(",");
  const disagree: string[] = [];
  for (const s of segments) {
    if (closed.has(s.id)) continue;
    for (const which of ["start", "end"] as const) {
      const rule = list(atNode.get(ends.get(s.id)![which])!.filter((id) => id !== s.id));
      const theirs = list(matcher.get(s.id)![which]);
      if (rule !== theirs) disagree.push(`#${s.id} ${which}: rule meets ${rule || "nothing"}, matcher ${theirs || "nothing"}`);
    }
  }
  return { compared: segments.length - closed.size, leftOut: closed.size, disagree };
}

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
  const ends = { compared: 0, leftOut: 0, disagree: [] as string[] };

  for (const session of usable) {
    const { samples, segments } = await loadRideContext(client, session.id);
    if (!samples.length) continue;
    const e = endsDisagree(segments);
    ends.compared += e.compared;
    ends.leftOut += e.leftOut;
    ends.disagree.push(...e.disagree.map((d) => `ride ${session.id} ${d}`));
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

  console.log(
    `ENDS: pieces the rule and buildEndAdjacency say meet, over ${ends.compared} pieces in every ride's box ` +
      `(${ends.leftOut} of closed ways left out): ${ends.disagree.length ? `${ends.disagree.length} DISAGREE` : "the same"}`,
  );
  for (const d of ends.disagree.slice(0, 5)) console.log(`  ${d}`);
  if (ends.disagree.length) failures.push(`${ends.disagree.length} piece end(s) where the rule and the matcher disagree on what meets`);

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
