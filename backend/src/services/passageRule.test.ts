import { test } from "node:test";
import assert from "node:assert/strict";
import { CONNECTOR_M, passageAdmits, pieceEnds, TINY_RUN_FIXES, type NetworkPiece, type PassageRun } from "./passageRule.js";
import { buildEndAdjacency } from "./segmentMatcher.js";
import type { Direction, Segment } from "../types/index.js";

// Ride 91's corner, as network: the north diagonal (1) ends at b, whose 22m leg
// (2) reaches Costilla at c; Costilla (3) runs c to the junction j; Weber north
// (4) runs j to n, Weber south (5) runs s to j; a 28m Pueblo piece (6) runs s
// to p, where the south diagonal (7) starts. Each piece is a whole OSM way
// unless a test says otherwise.
const piece = (id: number, from: string, to: string, lengthM: number, osmWayId = id, pieceIndex = 0): NetworkPiece => ({
  id, osmWayId, pieceIndex, startNodeId: from, endNodeId: to, lengthM,
});
const corner = (legM = 22): NetworkPiece[] => [
  piece(1, "a", "b", 140),
  piece(2, "b", "c", legM),
  piece(3, "c", "j", 33),
  piece(4, "j", "n", 45),
  piece(5, "s", "j", 46),
  piece(6, "s", "p", 28),
  piece(7, "p", "q", 131),
];
const run = (segmentId: number, direction: Direction, fromS: number, toS: number, fixes: number, qualified = false): PassageRun => ({
  segmentId, direction, startedMs: fromS * 1000, endedMs: toS * 1000, fixes, qualified,
});
// The runs ride 91 made there, in seconds from 17:04:22.
const ride91 = (): PassageRun[] => [
  run(1, "forward", 0, 33, 24, true), // north diagonal, kept
  run(3, "forward", 34, 39, 4), //       Costilla, 10m of 33
  run(4, "backward", 74, 80, 5), //      Weber north: the corner he waited at
  run(5, "backward", 81, 84, 3), //      Weber south, 18m of 46
  run(6, "backward", 84, 84, 1), //      one fix on the Pueblo piece
  run(7, "forward", 87, 106, 16, true), // south diagonal, kept
];
const admitted = (runs: PassageRun[], network = corner()) => [...passageAdmits(runs, network)].sort((a, b) => a - b);

test("RIDE 91: Costilla and Weber south are kept, the corner he waited at is refused", () => {
  // Weber north runs backward into j, the node Costilla had just arrived at,
  // so nothing can follow Costilla onto it; Weber south leaves j.
  assert.deepEqual(admitted(ride91()), [1, 3]);
});

test("a gap longer than the stitch window breaks the passage, and nothing is kept", () => {
  const runs = ride91();
  runs[3] = run(5, "backward", 85, 88, 3); // 46s after Costilla ended
  runs[4] = run(6, "backward", 88, 88, 1);
  runs[5] = run(7, "forward", 91, 110, 16, true);
  assert.deepEqual(admitted(runs), []);
});

test(`BOUNDARY: a 30m connector links, 31m does not (CONNECTOR_M is ${CONNECTOR_M})`, () => {
  // In metres, not in terms of the constant, so that moving CONNECTOR_M fails
  // here: a new value is a decision to measure with eval:passage first. Ride 91
  // needs 28m (the Pueblo piece below).
  assert.deepEqual(admitted(ride91(), corner(30)), [1, 3]);
  // Without the leg nothing reaches Costilla, and Weber south is two pieces
  // from the diagonal, so the whole turn goes.
  assert.deepEqual(admitted(ride91(), corner(31)), []);
});

test("tiny runs are never kept, even when they are all there is", () => {
  const runs = [
    run(1, "forward", 0, 33, 24, true),
    run(3, "forward", 34, 39, TINY_RUN_FIXES),
    run(5, "backward", 40, 44, TINY_RUN_FIXES),
    run(7, "forward", 47, 66, 16, true),
  ];
  assert.deepEqual(admitted(runs), []);
});

test("a tiny run does not block a passage: its piece is crossed as plain network", () => {
  // Weber south to the south diagonal goes through the Pueblo piece, which holds
  // a one-fix run; the passage still links across it.
  const runs = ride91().filter((r) => r.segmentId !== 4);
  assert.deepEqual(admitted(runs), [1, 2]);
});

test("no kept run after the dropped ones, as at the end of a ride: nothing is kept", () => {
  assert.deepEqual(admitted(ride91().slice(0, 5)), []);
});

test("no kept run before them, as at the start of a ride: nothing is kept", () => {
  assert.deepEqual(admitted(ride91().slice(1)), []);
});

test("a run entering by the wrong end is refused even when it is the only one", () => {
  // Costilla backward enters at j; from the diagonal's exit b, j is reachable
  // only along Costilla itself, which a link may not use.
  const runs = [
    run(1, "forward", 0, 33, 24, true),
    run(3, "backward", 34, 39, 4),
    run(2, "backward", 40, 60, 9, true), // back up the leg from c to b, kept
  ];
  assert.deepEqual(admitted(runs), []);
});

test("OUT AND BACK through a node is a passage: the return over the same piece is kept", () => {
  // Ride 82's shape on Chamberlain: out along Costilla to j (kept), turned
  // round just past j, back over Costilla in four fixes (dropped by the gate),
  // then up the leg from c (kept). Reaching c means riding Costilla back; the
  // witness confirmed Chamberlain's return as real ground.
  const runs = [
    run(3, "forward", 0, 10, 8, true),
    run(3, "backward", 11, 14, 4),
    run(2, "backward", 15, 30, 9, true),
  ];
  assert.deepEqual(admitted(runs), [1]);
});

test("a wrong-way flicker in the middle of a straight ride does not chain", () => {
  // Down the leg and on along Costilla, with four fixes the wrong way on
  // Costilla in between. The flicker would enter at j, and the kept run before
  // it ends at c, which reaches j only along Costilla itself.
  const runs = [
    run(1, "forward", 0, 33, 24, true),
    run(2, "forward", 34, 37, 4, true),
    run(3, "backward", 38, 41, 4),
    run(3, "forward", 42, 50, 8, true),
  ];
  assert.deepEqual(admitted(runs), []);
});

test("the chain keeping the most runs wins, not the first link found", () => {
  // From the kept run, X links first but dead-ends; Y links too and reaches
  // the next kept run. Taking the first link would keep nothing.
  const network = [
    piece(10, "a", "b", 100),
    piece(11, "b", "x", 40), // dead end
    piece(12, "b", "y", 40),
    piece(13, "y", "z", 100),
  ];
  const runs = [
    run(10, "forward", 0, 9, 10, true),
    run(11, "forward", 10, 14, 4), //  X
    run(12, "forward", 15, 19, 4), //  Y
    run(13, "forward", 20, 40, 12, true),
  ];
  assert.deepEqual(admitted(runs, network), [2]);
});

test("indices refer to the runs as given, whatever order they come in", () => {
  const reversed = ride91().reverse();
  // Costilla and Weber south sit at 4 and 2 once the list is reversed.
  assert.deepEqual(admitted(reversed), [2, 4]);
});

test("a run on a piece the network does not hold links to nothing", () => {
  const runs = ride91();
  runs[1] = run(99, "forward", 34, 39, 4);
  assert.deepEqual(admitted(runs), []);
});

test("kept runs are never returned: the rule only adds", () => {
  const all = ride91().map((r) => ({ ...r, qualified: true }));
  assert.deepEqual(admitted(all), []);
});

test("a link may not run along either run's own piece", () => {
  // A run back along a 10m spur would link to the kept run before it if the
  // link could use the spur itself: out and back on one piece is not a turn.
  const network = [piece(20, "a", "b", 100), piece(21, "b", "c", 10), piece(22, "b", "z", 100)];
  const runs = [
    run(20, "forward", 0, 20, 20, true),
    run(21, "backward", 21, 25, 4), // enters at c, the spur's far end
    run(22, "forward", 26, 46, 20, true),
  ];
  assert.deepEqual(admitted(runs, network), []);
});

test("when two chains reach the next kept run, the one keeping more runs wins", () => {
  // D1 can reach the closing run directly, across D3's 25m piece as a
  // connector, or through D3 itself; through D3 keeps both.
  const network = [
    piece(30, "a", "b", 100),
    piece(31, "b", "c", 40), // D1
    piece(32, "c", "d", 25), // D3
    piece(33, "d", "e", 100),
  ];
  const runs = [
    run(30, "forward", 0, 20, 20, true),
    run(31, "forward", 21, 26, 4),
    run(32, "forward", 27, 31, 4),
    run(33, "forward", 32, 52, 20, true),
  ];
  assert.deepEqual(admitted(runs, network), [1, 2]);
});

test("on a tie between two chains, the one through the earlier run wins", () => {
  // X and Y are parallel pieces from b to c, each run keeps one, and nothing
  // says which was ridden. The choice is pinned so that changing it is a
  // decision, not an accident.
  const network = [piece(100, "a", "b", 100), piece(101, "b", "c", 40), piece(102, "b", "c", 40), piece(103, "c", "d", 100)];
  const runs = [
    run(100, "forward", 0, 10, 10, true),
    run(101, "forward", 11, 15, 4), // X
    run(102, "forward", 16, 20, 4), // Y
    run(103, "forward", 21, 40, 15, true),
  ];
  assert.deepEqual(admitted(runs, network), [1]);
});

test("a kept run of two fixes still closes a passage", () => {
  // The gate kept two fixes 30m apart on a 40m piece. The dropped run before it
  // reaches it; nothing reaches the kept run after it, 40m on.
  const network = [piece(110, "a", "b", 100), piece(111, "b", "c", 40), piece(112, "c", "d", 40), piece(113, "d", "e", 100)];
  const runs = [
    run(110, "forward", 0, 10, 10, true),
    run(111, "forward", 11, 15, 4),
    run(112, "forward", 16, 22, TINY_RUN_FIXES, true),
    run(113, "forward", 23, 40, 15, true),
  ];
  assert.deepEqual(admitted(runs, network), [1]);
});

test("a link may not turn round on the first run's own piece either", () => {
  // A 20m piece ridden a to b, then a run starting back at a: reaching it means
  // riding the same piece back, unseen.
  const network = [piece(90, "a", "b", 20), piece(91, "a", "c", 40), piece(92, "c", "d", 100)];
  const runs = [
    run(90, "forward", 0, 4, 5, true),
    run(91, "forward", 5, 9, 4),
    run(92, "forward", 10, 30, 15, true),
  ];
  assert.deepEqual(admitted(runs, network), []);
});

test("a connector is crossed against the way it was digitised: the graph has no one-way streets", () => {
  // Ride 91's leg, digitised from Costilla up to the diagonal instead.
  const network = corner().map((p) => (p.id === 2 ? piece(2, "c", "b", 22) : p));
  assert.deepEqual(admitted(ride91(), network), [1, 3]);
});

test("node ids link whether they arrive as numbers or as text, through a connector too", () => {
  // Ride 91 with numeric node ids, then with the leg's ids as text while the
  // pieces it joins carry numbers: a bigint can arrive either way.
  const ids: Record<string, number> = { a: 1, b: 2, c: 3, j: 4, n: 5, s: 6, p: 7, q: 8 };
  const numeric = corner().map((p) => ({ ...p, startNodeId: ids[p.startNodeId]!, endNodeId: ids[p.endNodeId]! }));
  assert.deepEqual(admitted(ride91(), numeric), [1, 3]);
  const mixed = numeric.map((p) => (p.id === 2 ? { ...p, startNodeId: "2", endNodeId: "3" } : p));
  assert.deepEqual(admitted(ride91(), mixed), [1, 3]);
});

// -- time order ---------------------------------------------------------------

test("a dropped run inside a stitched kept run's span is a flicker, not a passage", () => {
  // Ride 51's shape: the stitcher joined a kept run's fragments across three
  // fixes on another course, so the kept run ends 18s after the dropped run
  // starts. The network alone would chain all three.
  const network = [piece(60, "a", "b", 100), piece(61, "b", "c", 40), piece(62, "c", "d", 100)];
  const runs = [
    run(60, "forward", 0, 30, 25, true),
    run(61, "forward", 12, 14, 3),
    run(62, "forward", 31, 50, 15, true),
  ];
  assert.deepEqual(admitted(runs, network), []);
});

test("BOUNDARY: a run starting the second the one before it ends links, a second earlier does not", () => {
  const network = [piece(60, "a", "b", 100), piece(61, "b", "c", 40), piece(62, "c", "d", 100)];
  const runs = (startS: number) => [
    run(60, "forward", 0, 10, 10, true),
    run(61, "forward", startS, 14, 4),
    run(62, "forward", 15, 35, 15, true),
  ];
  assert.deepEqual(admitted(runs(10), network), [1]);
  assert.deepEqual(admitted(runs(9), network), []);
});

// -- capped runs: slices meet at their cuts, not at the run's end nodes -------

// Way 50 from node s to node e, capped into three 150m slices that all carry s
// and e, as the importer stores them.
const capped = (): NetworkPiece[] => [
  piece(51, "s", "e", 150, 50, 0),
  piece(52, "s", "e", 150, 50, 1),
  piece(53, "s", "e", 150, 50, 2),
];

test("CAPPED RUN: between two kept slices, a run the right way on the middle slice is kept", () => {
  const runs = [
    run(51, "forward", 0, 30, 30, true),
    run(52, "forward", 31, 36, 5),
    run(53, "forward", 37, 67, 30, true),
  ];
  assert.deepEqual(admitted(runs, capped()), [1]);
});

test("CAPPED RUN: a wrong-way run on the middle slice is refused, as on any street", () => {
  // Read as stored, the middle slice runs s to e like the others: the kept run
  // before it leaves by e, where a backward run on it enters, and the backward
  // run leaves by s, where the kept run after it enters. Ride 51 put three fixes
  // the wrong way on BeaUTEiful Loop #47420, a middle slice.
  const runs = [
    run(51, "forward", 0, 30, 30, true),
    run(52, "backward", 31, 33, 3),
    run(53, "forward", 34, 64, 30, true),
  ];
  assert.deepEqual(admitted(runs, capped()), []);
});

test("a slice missing from a capped run is a gap: the slices either side do not meet", () => {
  // Slice 1 was under MIN_SEGMENT_M and never stored, so slice 0's far cut and
  // slice 2's near cut are 150m apart on the ground.
  const network = [piece(51, "s", "e", 150, 50, 0), piece(53, "s", "e", 150, 50, 2), piece(54, "e", "x", 100)];
  const runs = [
    run(51, "forward", 0, 30, 30, true),
    run(53, "forward", 31, 36, 5),
    run(54, "forward", 37, 60, 20, true),
  ];
  assert.deepEqual(admitted(runs, network), []);
});

test("a closed way cut at two nodes is two runs: the slices of one never meet the other", () => {
  // Way 70 runs u to v as one piece (#71) and back v to u as three slices (#72
  // to #74), as Dolomite Drive does. Keyed by way and node pair alone, the two
  // would be one family, and #71's end at v would read as a cut.
  const network = [
    piece(71, "u", "v", 60, 70, 0),
    piece(72, "v", "u", 150, 70, 0),
    piece(73, "v", "u", 150, 70, 1),
    piece(74, "v", "u", 150, 70, 2),
  ];
  const runs = [
    run(71, "forward", 0, 12, 12, true),
    run(72, "forward", 13, 18, 5),
    run(73, "forward", 19, 49, 30, true),
  ];
  assert.deepEqual(admitted(runs, network), [1]);
});

test("pieces meet where the matcher's buildEndAdjacency says they do", () => {
  // Numeric node ids, as Segment rows carry them: way 80 from node 1 to node 2
  // capped into slices 0, 1 and 3 (2 was dropped), a street ending at node 1,
  // one leaving node 2, and one touching nothing.
  const network: NetworkPiece[] = [
    { id: 81, osmWayId: 80, pieceIndex: 0, startNodeId: 1, endNodeId: 2, lengthM: 150 },
    { id: 82, osmWayId: 80, pieceIndex: 1, startNodeId: 1, endNodeId: 2, lengthM: 150 },
    { id: 84, osmWayId: 80, pieceIndex: 3, startNodeId: 1, endNodeId: 2, lengthM: 150 },
    { id: 85, osmWayId: 85, pieceIndex: 0, startNodeId: 3, endNodeId: 1, lengthM: 40 },
    { id: 86, osmWayId: 86, pieceIndex: 0, startNodeId: 2, endNodeId: 4, lengthM: 40 },
    { id: 87, osmWayId: 87, pieceIndex: 0, startNodeId: 5, endNodeId: 6, lengthM: 40 },
  ];
  const ends = pieceEnds(network);
  const meets = (id: number, which: "start" | "end") =>
    network
      .filter((q) => q.id !== id && [ends.get(q.id)!.start, ends.get(q.id)!.end].includes(ends.get(id)![which]))
      .map((q) => q.id)
      .sort((x, y) => x - y);
  const matcher = buildEndAdjacency(network as unknown as Segment[], 0);
  for (const p of network) {
    for (const which of ["start", "end"] as const) {
      assert.deepEqual(meets(p.id, which), [...matcher.get(p.id)![which]].sort((x, y) => x - y), `#${p.id} ${which}`);
    }
  }
  // And the cuts are where the slices say: 81 meets 82, 82 meets nothing past
  // its far cut, 84 meets the street leaving node 2.
  assert.deepEqual(meets(81, "end"), [82]);
  assert.deepEqual(meets(82, "end"), []);
  assert.deepEqual(meets(84, "end"), [86]);
});
