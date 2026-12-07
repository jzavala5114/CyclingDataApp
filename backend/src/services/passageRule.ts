import { STITCH_WINDOW_S } from "./segmentMatcher.js";
import type { Direction } from "../types/index.js";

// A turn made on short pieces of street, kept as one passage.
//
// The traversal gate (`qualifiesAt`) judges every run alone: 25m of its
// segment, or 70% of it. A rider who turns a corner crosses two or three short
// pieces near the junction, and the matcher splits the fixes among them, so
// each piece fails the gate and the turn is never drawn. Ride 91 (2026-12-01)
// lost Costilla and Weber that way: runs of 10m, 14m and 18m.
//
// This rule looks at the runs the gate dropped between two runs it kept. If
// they chain from the first kept run to the second through the network, each
// leaving by the node the one before it arrived at, they were ridden through
// and are kept too. A run that does not fit the chain is refused: on ride 91
// the corner Julian waited at put five fixes on Weber north of Costilla, a run
// that arrives at the junction Costilla had just arrived at, and no passage can
// go through it.
//
// What it does NOT check: where along a piece the fixes fell. Admission rests
// on the network saying the rider came through; what is drawn is still only
// the extent the run's own fixes covered, plus the clamp to a join the rider
// came through, as for any kept run (so production draws more metres than the
// runs' raw extents: 452.7m for the 24 runs below, against 263.2m raw).
//
// Stated limits, left on purpose:
//   - A loop piece (one node at both ends; 200 of 46,271 canonical pieces on
//     2026-12-06) has its entry and its exit at one node, so the direction
//     test cannot tell its two ways apart.
//   - When two chains keep the same number of runs, the one through the
//     earlier run wins. Nothing here says which was ridden; a test pins the
//     choice so that changing it is a decision.
//
// Measured 2026-12-06 over 51 rides with eval:gate's witness before it was
// built: 24 runs admitted, 18 witnessed, 0 denied, nothing lost. See
// context/session.md, "Ride 91". The review's fixes (slices joined at their
// cuts, no overlap allowed) changed none of the 24: eval:passage the same day.

/** The longest stretch of network that may join two runs of one passage. The
 * search may cross any piece but the two runs' own: one no fix landed on, or
 * one whose run was too short to count (TINY_RUN_FIXES). Ride 91 needed 22m
 * (the north Pueblo diagonal's leg down to Costilla, which Julian's fixes cut
 * across) and 28m (the Pueblo piece between Weber and the south diagonal,
 * which held one fix). */
export const CONNECTOR_M = 30;

/** Runs of this many fixes or fewer carry no trustworthy direction: one fix
 * 180 degrees off can flip one. They are never admitted, and a passage crosses
 * their segment as plain network. */
export const TINY_RUN_FIXES = 2;

export interface PassageRun {
  segmentId: number;
  direction: Direction;
  startedMs: number;
  endedMs: number;
  fixes: number;
  /** Whether the traversal gate kept it on its own. */
  qualified: boolean;
}

/** A piece of the network: what the matcher loaded for this ride. */
export interface NetworkPiece {
  id: number;
  osmWayId: number | string;
  /** Which slice of a capped run this is; 0 for a piece that is a whole run. */
  pieceIndex: number;
  startNodeId: number | string;
  endNodeId: number | string;
  lengthM: number;
}

/** Where a piece starts and ends on the ground, as graph nodes. */
export interface PieceEnds {
  start: string;
  end: string;
}

// A slice of a capped run carries the run's two end nodes, not its own (see
// buildEndAdjacency in segmentMatcher.ts). Of a run cut into slices 0 to n,
// slice 0 starts at the run's start node and slice n ends at its end node;
// every other end is a cut that only the two slices either side of it share.
// Read as stored, every slice would run from the run's start to its end, and
// between two kept slices a run the wrong way would chain while a run the
// right way could not (ride 51 has that shape on BeaUTEiful Loop #47420).
//
// The slices of one run are the pieces of one OSM way with the same two end
// nodes in the same order. Unlike buildEndAdjacency, the order counts: a closed
// way cut at two nodes makes two runs between the same nodes, one each way
// round (55 such pairs in the network, 2026-12-06: Dolomite Drive #34498 one
// way, #34499 to #34501 the other), and their slices must not meet. A missing
// piece_index (a slice under MIN_SEGMENT_M, dropped) is a gap: the slices
// either side do not meet. A run of one piece, or the only slice of a run
// inside the ride's box, keeps its node ids, as in buildEndAdjacency.
export function pieceEnds(network: readonly NetworkPiece[]): Map<number, PieceEnds> {
  const runs = new Map<string, NetworkPiece[]>();
  for (const p of network) {
    const key = `${p.osmWayId}|${p.startNodeId}|${p.endNodeId}`;
    const run = runs.get(key);
    if (run) run.push(p);
    else runs.set(key, [p]);
  }
  const ends = new Map<number, PieceEnds>();
  for (const [key, run] of runs) {
    const sliced = run.length > 1;
    const last = Math.max(...run.map((p) => Number(p.pieceIndex)));
    for (const p of run) {
      const i = Number(p.pieceIndex);
      ends.set(p.id, {
        start: sliced && i !== 0 ? `${key}|cut ${i}` : String(p.startNodeId),
        end: sliced && i !== last ? `${key}|cut ${i + 1}` : String(p.endNodeId),
      });
    }
  }
  return ends;
}

const entryOf = (e: PieceEnds, d: Direction) => (d === "forward" ? e.start : e.end);
const exitOf = (e: PieceEnds, d: Direction) => (d === "forward" ? e.end : e.start);

type Graph = Map<string, Array<{ to: string; lengthM: number; pieceId: number }>>;

// Undirected: a rider on a sidewalk does not follow one-way streets.
function graphOf(network: readonly NetworkPiece[], ends: ReadonlyMap<number, PieceEnds>): Graph {
  const graph: Graph = new Map();
  const add = (a: string, b: string, lengthM: number, pieceId: number) => {
    const out = graph.get(a);
    if (out) out.push({ to: b, lengthM, pieceId });
    else graph.set(a, [{ to: b, lengthM, pieceId }]);
  };
  for (const p of network) {
    const { start, end } = ends.get(p.id)!;
    add(start, end, p.lengthM, p.id);
    add(end, start, p.lengthM, p.id);
  }
  return graph;
}

// Can `to` be reached from `from` within `limitM` of network, without using
// the pieces in `avoid`? The two runs' own pieces are avoided, or a passage
// could turn round on one of them.
function reaches(graph: Graph, from: string, to: string, limitM: number, avoid: ReadonlySet<number>): boolean {
  if (from === to) return true;
  const best = new Map<string, number>([[from, 0]]);
  const queue: Array<[number, string]> = [[0, from]];
  while (queue.length > 0) {
    queue.sort((x, y) => x[0] - y[0]);
    const [d, node] = queue.shift()!;
    if (node === to) return true;
    if (d > (best.get(node) ?? Infinity)) continue;
    for (const edge of graph.get(node) ?? []) {
      if (avoid.has(edge.pieceId)) continue;
      const next = d + edge.lengthM;
      if (next > limitM || next >= (best.get(edge.to) ?? Infinity)) continue;
      best.set(edge.to, next);
      queue.push([next, edge.to]);
    }
  }
  return false;
}

/**
 * Which runs the gate dropped belong to a passage between two runs it kept.
 * Returns indices into `runs`; never a run the gate kept, never a tiny one.
 *
 * Between each pair of consecutive kept runs, the dropped runs form a small
 * graph: run A links to a later run B when B starts within the stitch window of
 * A's end, not before it, and B's entry node is A's exit node, or is reached
 * from it within CONNECTOR_M of network. The chain from the first kept run to
 * the second that admits the most dropped runs wins; the runs off it are
 * refused. No chain, no admission.
 */
export function passageAdmits(
  runs: readonly PassageRun[],
  network: readonly NetworkPiece[],
  { connectorM = CONNECTOR_M, windowS = STITCH_WINDOW_S }: { connectorM?: number; windowS?: number } = {},
): Set<number> {
  const ends = pieceEnds(network);
  const graph = graphOf(network, ends);
  const order = runs
    .map((_, i) => i)
    .sort((a, b) => runs[a]!.startedMs - runs[b]!.startedMs || a - b)
    .filter((i) => runs[i]!.qualified || runs[i]!.fixes > TINY_RUN_FIXES);

  const links = (a: PassageRun, b: PassageRun): boolean => {
    // B may not start before A has ended. Runs straight from the matcher never
    // overlap (each fix belongs to one run); an overlap means the stitcher
    // joined A's fragments across B, so B is a flicker inside one traversal of
    // A's piece, not a step of a passage. Ride 51: a kept run on BeaUTEiful Loop
    // #47420 from 17:44:44 to 17:45:15, and inside it three fixes the wrong way
    // (17:44:54 to :56) that the witness denies.
    const gapS = (b.startedMs - a.endedMs) / 1000;
    if (gapS > windowS || gapS < 0) return false;
    // Two runs on one piece link too, when the second enters by the node the
    // first left by: an out-and-back through that node. Ride 82 turned round
    // 10m past the end of Chamberlain #25830 and came back over it, a return
    // the witness confirms. A flicker the wrong way mid-traversal cannot chain:
    // the run after it would have to start back where the rider came in.
    const ea = ends.get(a.segmentId);
    const eb = ends.get(b.segmentId);
    if (!ea || !eb) return false;
    return reaches(graph, exitOf(ea, a.direction), entryOf(eb, b.direction), connectorM, new Set([a.segmentId, b.segmentId]));
  };

  const admitted = new Set<number>();
  for (let from = 0; from < order.length; from++) {
    if (!runs[order[from]!]!.qualified) continue;
    let to = from + 1;
    while (to < order.length && !runs[order[to]!]!.qualified) to++;
    if (to >= order.length || to === from + 1) continue;

    // Longest chain from `from` to `to`, counting the dropped runs it passes.
    const best = new Map<number, number>([[from, 0]]);
    const previous = new Map<number, number>();
    for (let x = from + 1; x <= to; x++) {
      for (let w = from; w < x; w++) {
        const sofar = best.get(w);
        if (sofar === undefined || !links(runs[order[w]!]!, runs[order[x]!]!)) continue;
        const score = sofar + (x < to ? 1 : 0);
        if (score > (best.get(x) ?? -1)) {
          best.set(x, score);
          previous.set(x, w);
        }
      }
    }
    if (!best.get(to)) continue;
    for (let x = previous.get(to); x !== undefined && x !== from; x = previous.get(x)) admitted.add(order[x]!);
  }
  return admitted;
}
