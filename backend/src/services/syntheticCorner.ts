import type { PoolClient } from "pg";
import type { Segment, SessionSample } from "../types/index.js";

// TEST SUPPORT, not used by the server: one synthetic corner that the real
// matcher splits into kept / gate-dropped / kept, so tests can show that
// processSession and traceSession both apply the passage rule, the same way.
//
// First Street runs east as two pieces, 100m (#1) and the corner piece (#2,
// `cornerM`, 40m by default) to the junction with Corner Avenue (#3), which
// runs 120m south. The rider goes east, cuts the corner diagonally from
// `turnAtM` along First Street (20m short of the junction by default), and
// goes south: a fix every second at 5 m/s. At the defaults the matcher gives
// #2 three fixes and an 18.5m span (46%), which the gate drops and the passage
// rule keeps. At `turnAtM: 115` it gets two fixes, which no passage may keep.
//
// `connectorM` puts a piece of that length (#4) between #1 and the corner
// piece, and the phone loses every fix from 5m before it to 5m past it, as a
// pocketed phone can: the passage then needs a connector with no fix on it.
// `waitS` stops the rider for that long inside the same gap, as at a light, so
// the link from #1 to the corner piece spans the wait.
//
// Synthetic coordinates only: no ride's GPS is ever committed.

const LON0 = -104.82;
const LAT0 = 38.85;
const at = (x: number, y: number): [number, number] => [
  LON0 + x / (111320 * Math.cos((LAT0 * Math.PI) / 180)),
  LAT0 + y / 110540,
];

const piece = (
  id: number,
  from: [number, number],
  to: [number, number],
  startNodeId: number,
  endNodeId: number,
  bearingDeg: number,
  streetName: string,
): Segment =>
  ({
    id,
    osmWayId: 9000 + id,
    kind: "road",
    streetName,
    startNodeId,
    endNodeId,
    pieceIndex: 0,
    lengthM: Math.hypot(to[0] - from[0], to[1] - from[1]),
    bearingDeg,
    geom: { type: "LineString", coordinates: [at(...from), at(...to)] },
  }) as Segment;

export interface CornerOptions {
  turnAtM?: number;
  cornerM?: number;
  connectorM?: number;
  waitS?: number;
}

export function cornerRide({ cornerM = 40, connectorM = 0, waitS = 0, ...rest }: CornerOptions = {}): {
  samples: SessionSample[];
  segments: Segment[];
} {
  const join = 100 + connectorM; // where the corner piece starts
  const end = join + cornerM;
  const turnAtM = rest.turnAtM ?? end - 20;
  const segments =
    connectorM > 0
      ? [
          piece(1, [0, 0], [100, 0], 1, 2, 90, "First Street"),
          piece(4, [100, 0], [join, 0], 2, 5, 90, "First Street"),
          piece(2, [join, 0], [end, 0], 5, 3, 90, "First Street"),
          piece(3, [end, 0], [end, -120], 3, 4, 180, "Corner Avenue"),
        ]
      : [
          piece(1, [0, 0], [100, 0], 1, 2, 90, "First Street"),
          piece(2, [100, 0], [end, 0], 2, 3, 90, "First Street"),
          piece(3, [end, 0], [end, -120], 3, 4, 180, "Corner Avenue"),
        ];
  const path: Array<[number, number]> = [];
  for (let x = 0; x <= turnAtM; x += 5) path.push([x, 0]);
  for (let k = 1; ; k++) {
    const p: [number, number] = [turnAtM + 5 * k * Math.SQRT1_2, -5 * k * Math.SQRT1_2];
    if (p[0] >= end) break;
    path.push(p);
  }
  for (let y = -(end - turnAtM); y >= -120; y -= 5) path.push([end, y]);

  // Every point keeps its second along the ride; the ones the phone lost are
  // left out, and everything after the gap comes `waitS` later.
  const lost = ([x, y]: [number, number]) => connectorM > 0 && y === 0 && x >= 100 && x <= join;
  const samples: SessionSample[] = [];
  path.forEach(([x, y], i) => {
    if (lost([x, y])) return;
    const late = connectorM > 0 && x > join ? waitS : 0;
    const [lon, lat] = at(x, y);
    samples.push({
      id: samples.length + 1,
      sessionId: 1,
      recordedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i + late)).toISOString(),
      lat,
      lon,
      elevationM: 1800,
      elevationSource: "barometer",
      altitudeAccuracyM: 1,
      headingDeg: null,
      speedMps: 5,
      accuracyM: 5,
    } as SessionSample);
  });
  return { samples, segments };
}

/** A pg client that answers processSession's reads from a synthetic ride, every
 * terrain height from the cache so nothing is fetched, and records every
 * statement. */
export function rideClient(samples: SessionSample[], segments: Segment[]) {
  const statements: Array<{ text: string; values: unknown[] }> = [];
  let nextId = 9000;
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      statements.push({ text, values });
      if (/from session_samples/.test(text)) return { rows: samples };
      if (/from segments\s+where geom && ST_MakeEnvelope/i.test(text)) return { rows: segments };
      if (/from segment_dem_elevations/.test(text)) {
        const [ids, dirs, dists] = values as [number[], string[], number[]];
        return { rows: ids.map((id, i) => ({ segment_id: id, direction: dirs[i], distance_m: dists[i], elevation_m: 1800 })) };
      }
      if (/insert into session_segment_matches/.test(text)) return { rows: [{ id: nextId++ }] };
      return { rows: [] };
    },
  };
  return { client: client as unknown as PoolClient, statements };
}

/** The runs processSession merged, as `segmentId|direction`, in the order it
 * wrote them. */
export const mergedRuns = (statements: ReadonlyArray<{ text: string; values: unknown[] }>): string[] =>
  statements
    .filter((s) => /insert into session_segment_matches/.test(s.text))
    .map((s) => `${s.values[1]}|${s.values[2]}`);
