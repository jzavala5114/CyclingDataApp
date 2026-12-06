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
// the extent the run's own fixes covered (plus the clamp to a join the rider
// came through, as for any kept run).
//
// Measured 2026-12-06 over 51 rides with eval:gate's witness before it was
// built: 24 runs admitted, 18 witnessed, 0 denied, nothing lost. See
// context/session.md, "Ride 91".

/** The longest stretch of network with no fix on it that may join two runs of
 * one passage. Ride 91 needed 22m (the north Pueblo diagonal's leg down to
 * Costilla) and 28m (the Pueblo piece between Weber and the south diagonal). */
export const CONNECTOR_M = 30;

/** Runs of this many fixes or fewer carry no trustworthy direction: one fix
 * 180 degrees off can flip one. They are never admitted, and a passage crosses
 * their segment as plain network. */
export const TINY_RUN_FIXES = 2;

/** Two consecutive runs may overlap in time by this much; the matcher's runs
 * can share an instant at a handover. */
export const OVERLAP_TOLERANCE_S = 2;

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
  startNodeId: number | string;
  endNodeId: number | string;
  lengthM: number;
}

export interface PassageOptions {
  connectorM?: number;
  windowS?: number;
}

const entryOf = (p: NetworkPiece, d: Direction) => String(d === "forward" ? p.startNodeId : p.endNodeId);
const exitOf = (p: NetworkPiece, d: Direction) => String(d === "forward" ? p.endNodeId : p.startNodeId);

type Graph = Map<string, Array<{ to: string; lengthM: number; pieceId: number }>>;

// Undirected: a rider on a sidewalk does not follow one-way streets.
function graphOf(network: readonly NetworkPiece[]): Graph {
  const graph: Graph = new Map();
  const add = (a: string, b: string, lengthM: number, pieceId: number) => {
    const out = graph.get(a);
    if (out) out.push({ to: b, lengthM, pieceId });
    else graph.set(a, [{ to: b, lengthM, pieceId }]);
  };
  for (const p of network) {
    add(String(p.startNodeId), String(p.endNodeId), p.lengthM, p.id);
    add(String(p.endNodeId), String(p.startNodeId), p.lengthM, p.id);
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
 * A's end and B's entry node is A's exit node, or is reached from it within
 * CONNECTOR_M of network. The chain from the first kept run to the second that
 * admits the most dropped runs wins; the runs off it are refused. No chain, no
 * admission.
 */
export function passageAdmits(
  runs: readonly PassageRun[],
  network: readonly NetworkPiece[],
  { connectorM = CONNECTOR_M, windowS = STITCH_WINDOW_S }: PassageOptions = {},
): Set<number> {
  const pieces = new Map(network.map((p) => [p.id, p]));
  const graph = graphOf(network);
  const order = runs
    .map((_, i) => i)
    .sort((a, b) => runs[a]!.startedMs - runs[b]!.startedMs || a - b)
    .filter((i) => runs[i]!.qualified || runs[i]!.fixes > TINY_RUN_FIXES);

  const links = (a: PassageRun, b: PassageRun): boolean => {
    // Two runs on one piece link too, when the second enters by the node the
    // first left by: an out-and-back through that node. Ride 82 turned round
    // 10m past the end of Chamberlain #25830 and came back over it, a return
    // the witness confirms. A flicker the wrong way mid-traversal cannot chain:
    // the run after it would have to start back where the rider came in.
    const gapS = (b.startedMs - a.endedMs) / 1000;
    if (gapS > windowS || gapS < -OVERLAP_TOLERANCE_S) return false;
    const pa = pieces.get(a.segmentId);
    const pb = pieces.get(b.segmentId);
    if (!pa || !pb) return false;
    return reaches(graph, exitOf(pa, a.direction), entryOf(pb, b.direction), connectorM, new Set([pa.id, pb.id]));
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
