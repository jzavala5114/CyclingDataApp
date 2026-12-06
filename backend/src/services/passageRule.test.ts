import { test } from "node:test";
import assert from "node:assert/strict";
import { CONNECTOR_M, passageAdmits, TINY_RUN_FIXES, type NetworkPiece, type PassageRun } from "./passageRule.js";
import type { Direction } from "../types/index.js";

// Ride 91's corner, as network: the north diagonal (1) ends at b, whose 22m leg
// (2) reaches Costilla at c; Costilla (3) runs c to the junction j; Weber north
// (4) runs j to n, Weber south (5) runs s to j; a 28m Pueblo piece (6) runs s
// to p, where the south diagonal (7) starts.
const piece = (id: number, from: string, to: string, lengthM: number): NetworkPiece => ({
  id, startNodeId: from, endNodeId: to, lengthM,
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

test("BOUNDARY: a connector of exactly CONNECTOR_M links, a metre more does not", () => {
  assert.deepEqual(admitted(ride91(), corner(CONNECTOR_M)), [1, 3]);
  // Without the leg nothing reaches Costilla, and Weber south is two pieces
  // from the diagonal, so the whole turn goes.
  assert.deepEqual(admitted(ride91(), corner(CONNECTOR_M + 1)), []);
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
