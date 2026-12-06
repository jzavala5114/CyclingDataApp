import type { Segment, SessionSample } from "../types/index.js";

// TEST SUPPORT, not used by the server: one synthetic corner that the real
// matcher splits into kept / gate-dropped / kept, so tests can show that
// processSession and traceSession both apply the passage rule.
//
// First Street runs east as two pieces, 100m (#1) and the corner piece (#2,
// `cornerM`, 40m by default) to the junction with Corner Avenue (#3), which
// runs 120m south. The rider goes east, cuts the corner diagonally from
// `turnAtM` along First Street, and goes south: a fix every second at 5 m/s.
// At the defaults the matcher gives #2 three fixes and an 18.5m span (46%),
// which the gate drops and the passage rule keeps. At `turnAtM: 115` it gets
// two fixes, which no passage may keep. Synthetic coordinates only: no ride's
// GPS is ever committed.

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

export function cornerRide({ turnAtM = 120, cornerM = 40 }: { turnAtM?: number; cornerM?: number } = {}): {
  samples: SessionSample[];
  segments: Segment[];
} {
  const end = 100 + cornerM;
  const segments = [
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
  const samples = path.map(([x, y], i) => {
    const [lon, lat] = at(x, y);
    return {
      id: i + 1,
      sessionId: 1,
      recordedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
      lat,
      lon,
      elevationM: 1800,
      elevationSource: "barometer",
      altitudeAccuracyM: 1,
      headingDeg: null,
      speedMps: 5,
      accuracyM: 5,
    } as SessionSample;
  });
  return { samples, segments };
}
