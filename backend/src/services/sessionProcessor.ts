import type { PoolClient } from "pg";
import {
  matchSamplesToSegments,
  stitchFragmentedRuns,
  buildEndAdjacency,
  ENDPOINT_SNAP_M,
  type EndNeighbours,
} from "./segmentMatcher.js";
import {
  assessRun,
  clampCoverageToPassage,
  mergeBuckets,
  mergeCoverage,
  passageFor,
  qualifiesAt,
  savePassBuckets,
  type BucketSample,
} from "./elevationAggregator.js";
import { rejectElevationSpikes, smoothElevations } from "./elevationSmoothing.js";
import { passageAdmits } from "./passageRule.js";
import { rejectImpossibleSpeeds } from "./positionSpikes.js";
import { demKey, ensureDemElevations, type DemPosition } from "./demElevation.js";
import { fitAnchor, MIN_POINTS_FOR_ANCHOR } from "./anchorFit.js";
import type { Direction, Segment, SessionSample } from "../types/index.js";

// Candidate segments come from a box around the session's own samples. Fine
// for a prototype where a session is one short ride.
const BBOX_PAD_DEG = 0.005; // ~500m

// One run the traversal gate rejected, with the measurements behind the
// decision. A rejection has two very different causes that a bare count cannot
// tell apart: a genuine intersection touch, which SHOULD be rejected, and a
// real traversal the matcher chopped into pieces too short to qualify, which
// should not. `stitchedSpanM` is what separates them -- it is how far this run
// and every other run on the same segment and direction reach between them, so
// a fragment shows a large stitched span while a touch stays near zero.
export interface DiscardedRun {
  segmentId: number;
  streetName: string | null;
  kind: string;
  direction: Direction;
  segmentLengthM: number;
  spanM: number;
  coverageFraction: number;
  sampleCount: number;
  // How many runs in this session landed on the same segment and direction.
  // More than one means the traversal was broken up.
  runsOnSameSegment: number;
  stitchedSpanM: number;
  stitchedWouldQualify: boolean;
  // Seconds between the previous run on this same segment+direction ending and
  // this one starting; null if this is the first. Fragments of one traversal
  // are separated by a dropped fix or two, so a few seconds. Two genuinely
  // separate crossings of the same block are minutes apart. This is the signal
  // that lets stitching tell them apart.
  gapToPreviousRunS: number | null;
}

export interface ProcessResult {
  matchedRuns: number;
  discardedRuns: number;
  // Of matchedRuns, the runs the traversal gate dropped and the passage rule
  // kept: short pieces a turn went through (passageRule.ts).
  passageRuns: number;
  // Metres subtracted from this ride to line it up with the terrain model,
  // or null if it was merged unanchored.
  demOffsetM: number | null;
  demPoints: number;
  // Fixes dropped for claiming a physically impossible height. Reported so a
  // ride that is mostly spikes is visible rather than silently thinned.
  rejectedSpikes: number;
  // Fixes dropped for claiming a physically impossible position: a multipath
  // bounce that would need the rider to exceed MAX_PLAUSIBLE_MPS to reach and
  // to leave. Counted separately from the height spikes above because they are
  // different defects with different causes.
  rejectedSpeeds: number;
  // Diagnostics only -- never written to the database, and stripped from the
  // API response. The rebuild script aggregates these.
  discards: DiscardedRun[];
}

interface QualifyingRun {
  segment: Segment;
  direction: Direction;
  buckets: BucketSample[];
  coveredFromM: number;
  coveredToM: number;
  firstSampleId: number;
  lastSampleId: number;
}

// Folds one ride's qualifying runs into the model: each run's heights into the
// running means, its extent into the coverage, a match row, and the same
// heights again under that row's id as the pass's own.
//
// The means and the pass rows are written from ONE array, after the anchor, so
// they cannot disagree. The map fits a slope to the pass rows only while they
// account for every pass in a window's means (gradientBuilder.ts), and a pass
// row that differed from what its mean holds would draw a shape the model
// never had.
//
// Exported for its tests, not for callers.
export async function mergeRuns(
  client: PoolClient,
  sessionId: number,
  runs: QualifyingRun[],
  anchorM: number | null,
): Promise<void> {
  for (const run of runs) {
    const buckets =
      anchorM == null
        ? run.buckets
        : run.buckets.map((b) => ({ ...b, elevationM: b.elevationM - anchorM }));
    await mergeBuckets(client, run.segment.id, run.direction, buckets);
    await mergeCoverage(client, run.segment.id, run.direction, run.coveredFromM, run.coveredToM);
    const { rows } = await client.query<{ id: number }>(
      `insert into session_segment_matches
         (session_id, segment_id, direction, first_sample_id, last_sample_id)
       values ($1, $2, $3, $4, $5)
       returning id`,
      [sessionId, run.segment.id, run.direction, run.firstSampleId, run.lastSampleId],
    );
    await savePassBuckets(client, rows[0].id, buckets);
  }
}

// How far this ride sits from the terrain model, one reading per bucket the DEM
// knows the ground for.
//
// Not one scalar per segment: fitting that finely would absorb the real terrain
// along with the error. These set the ride's overall level and nothing else.
//
// **Exported for its tests, not for callers.** This is the other half of the
// claim that removing the sliding anchor cannot move a stored elevation:
// `fitAnchor` is verified against main's `fitDemOffset` over 20,000 random
// inputs, but that proves nothing about what is FED to it. This loop is main's
// residual loop verbatim -- same iteration order, same `demKey`, same loose
// `== null` skip -- and order matters, so it needs a test of its own rather
// than a diff someone did once.
export function collectAnchorResiduals(runs: QualifyingRun[], dem: Map<string, number>): number[] {
  const residualsM: number[] = [];
  for (const run of runs) {
    for (const bucket of run.buckets) {
      const reference = dem.get(
        demKey({ segmentId: run.segment.id, direction: run.direction, distanceM: bucket.distanceM }),
      );
      if (reference == null) continue;
      residualsM.push(bucket.elevationM - reference);
    }
  }
  return residualsM;
}

// Map-matches a session's samples against nearby segments and folds the
// result into the persistent elevation model.
//
// Shared by POST /sessions/:id/end and the offline rebuild, so that
// reprocessing old rides goes through exactly the same matching, gating and
// averaging as a ride coming off the phone -- a rebuild that drifted from the
// live path would quietly produce a model the app could never reproduce.
//
// Everything runs on the caller's client so the whole thing is one
// transaction: a session either lands in the model completely or not at all.
export async function processSession(
  client: PoolClient,
  sessionId: number,
): Promise<ProcessResult> {
  const { rows: sampleRows } = await client.query<SessionSample>(
    `select id, session_id as "sessionId", recorded_at as "recordedAt", lat, lon,
            elevation_m as "elevationM", elevation_source as "elevationSource",
            altitude_accuracy_m as "altitudeAccuracyM", heading_deg as "headingDeg",
            speed_mps as "speedMps", accuracy_m as "accuracyM"
       from session_samples where session_id = $1 order by recorded_at`,
    [sessionId],
  );

  if (sampleRows.length === 0) {
    return {
      matchedRuns: 0, discardedRuns: 0, passageRuns: 0, demOffsetM: null,
      demPoints: 0, rejectedSpikes: 0, rejectedSpeeds: 0, discards: [],
    };
  }

  const lats = sampleRows.map((s) => s.lat);
  const lons = sampleRows.map((s) => s.lon);
  const { rows: segmentRows } = await client.query<Segment>(
    `select id, osm_way_id as "osmWayId", kind, street_name as "streetName",
            start_node_id as "startNodeId", end_node_id as "endNodeId",
            piece_index as "pieceIndex",
            ST_AsGeoJSON(geom)::json as geom, length_m as "lengthM", bearing_deg as "bearingDeg"
       from segments
      where geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)
        -- Sidewalks are represented by the road they run alongside, so only
        -- canonical geometry is a match candidate. Riding the sidewalk still
        -- matches, via the parent road a few metres away.
        and canonical_segment_id is null`,
    [
      Math.min(...lons) - BBOX_PAD_DEG,
      Math.min(...lats) - BBOX_PAD_DEG,
      Math.max(...lons) + BBOX_PAD_DEG,
      Math.max(...lats) + BBOX_PAD_DEG,
    ],
  );

  // Spikes are removed before the EMA, not after: smoothing an impossible
  // reading spreads it over the fixes around it instead of deleting it, so by
  // the time it reaches the buckets it has contaminated its neighbours too.
  // Impossible positions go first, because the elevation test scales a fix's
  // deviation by the distance to its neighbours -- so a fix that claims to be
  // 300m away corrupts the judgement of the fixes either side of it before its
  // own height is ever considered.
  const { kept: reachable, rejected: rejectedSpeeds } = rejectImpossibleSpeeds(sampleRows);
  const { kept, rejected: rejectedSpikes } = rejectElevationSpikes(reachable);
  const smoothed = smoothElevations(kept);
  // Rejoined before gating, not after: the gate judges whether a run covered
  // ground, and a traversal chopped into pieces cannot answer that honestly.
  // One value, handed to both the matcher below and the coverage clamp further
  // down. They must agree about which segment ends count as the same junction:
  // the matcher uses it to prefer a connected candidate, and the clamp uses it
  // to decide whether a line may reach a boundary. Changing it for one and not
  // the other would paint to joins the matcher never believed in.
  const endpointSnapM = ENDPOINT_SNAP_M;
  const runs = stitchFragmentedRuns(
    matchSamplesToSegments(smoothed, segmentRows, { endpointSnapM }),
  );
  const segmentsById = new Map(segmentRows.map((s) => [s.id, s]));
  // Which segment held each fix, and what touches each segment at each of its
  // ends. Together these answer "did the rider come through this join", which
  // is what stops a line being trimmed back from a boundary it was ridden
  // across -- see clampCoverageToPassage.
  const endAdjacency = buildEndAdjacency(segmentRows, endpointSnapM);
  const landedOn = new Map<number, number>();
  for (const run of runs) for (const sample of run.samples) landedOn.set(sample.id, run.segmentId);
  const NO_NEIGHBOURS: EndNeighbours = { start: new Set(), end: new Set() };
  // Used to hand each run the fix either side of it, so a short segment
  // crossed between two fixes can still be shown to have been ridden.
  const orderById = new Map(smoothed.map((s, i) => [s.id, i]));

  // Bucket everything first and write nothing yet: the anchor offset is fit
  // across the whole ride, so no part of it can be merged until all of it has
  // been measured.
  const qualifying: QualifyingRun[] = [];
  const rejected: Array<{ run: (typeof runs)[number]; segment: Segment; assessment: ReturnType<typeof assessRun> }> = [];
  // Every run with the gate's verdict and what it would merge, in run order:
  // the passage rule below decides on the dropped runs between two kept ones,
  // so nothing can be filed until every run has been assessed.
  const assessed: Array<{
    run: (typeof runs)[number];
    segment: Segment;
    assessment: ReturnType<typeof assessRun>;
    mergeable: QualifyingRun;
  }> = [];
  // Every run's reach along its segment, kept per segment+direction so a
  // traversal broken into fragments can be recognised afterwards.
  const reachByKey = new Map<string, { from: number; to: number; runs: number }>();
  const keyFor = (segmentId: number, direction: Direction) => `${segmentId}|${direction}`;
  // When the previous run on each segment+direction finished, so the gap to the
  // next one can be measured. Runs arrive in chronological order.
  const lastEndByKey = new Map<string, number>();
  const gapByRun = new Map<(typeof runs)[number], number | null>();

  for (const run of runs) {
    const segment = segmentsById.get(run.segmentId);
    if (!segment) continue;
    // Runs that only clipped a segment -- crossing it at an intersection, or
    // sitting at a light beside it -- are dropped rather than merged, so they
    // can't invent a gradient line for a street that was never ridden.
    const firstIndex = orderById.get(run.samples[0].id) ?? 0;
    const lastIndex = orderById.get(run.samples[run.samples.length - 1].id) ?? 0;
    const beforeSample = firstIndex > 0 ? smoothed[firstIndex - 1] : undefined;
    const afterSample = lastIndex < smoothed.length - 1 ? smoothed[lastIndex + 1] : undefined;
    const assessment = assessRun(run, segment, {
      before: beforeSample,
      after: afterSample,
    });
    const { profile } = assessment;

    const secondsBetween = (a: SessionSample, b: SessionSample) =>
      Math.abs(Date.parse(b.recordedAt) - Date.parse(a.recordedAt)) / 1000;
    const passage = passageFor(
      run.direction,
      endAdjacency.get(segment.id) ?? NO_NEIGHBOURS,
      beforeSample
        ? {
            segmentId: landedOn.get(beforeSample.id) ?? null,
            gapS: secondsBetween(beforeSample, run.samples[0]),
          }
        : null,
      afterSample
        ? {
            segmentId: landedOn.get(afterSample.id) ?? null,
            gapS: secondsBetween(run.samples[run.samples.length - 1], afterSample),
          }
        : null,
    );
    const extent = clampCoverageToPassage(profile, segment, passage);

    const key = keyFor(segment.id, run.direction);
    // Deliberately the RAW extent. `reach` exists to answer "was this rejected
    // run a fragment of a real traversal", which is a question about where the
    // fixes actually were; the clamp would answer it with a pass-through this
    // run never demonstrated.
    const reach = reachByKey.get(key) ?? { from: Infinity, to: -Infinity, runs: 0 };
    reach.from = Math.min(reach.from, profile.coveredFromM);
    reach.to = Math.max(reach.to, profile.coveredToM);
    reach.runs += 1;
    reachByKey.set(key, reach);

    const startedMs = Date.parse(run.samples[0].recordedAt);
    const endedMs = Date.parse(run.samples[run.samples.length - 1].recordedAt);
    const previousEndMs = lastEndByKey.get(key);
    gapByRun.set(run, previousEndMs == null ? null : (startedMs - previousEndMs) / 1000);
    lastEndByKey.set(key, endedMs);

    assessed.push({
      run,
      segment,
      assessment,
      mergeable: {
        segment,
        direction: run.direction,
        buckets: profile.buckets,
        // The clamped extent, not the raw one. The gate above still judges the
        // raw span, so widening here can only change how far an accepted line
        // is drawn -- the clamp never turns a rejected run into a drawn one.
        // (The passage rule below can; it decides on its own evidence.)
        coveredFromM: extent.coveredFromM,
        coveredToM: extent.coveredToM,
        firstSampleId: run.samples[0].id,
        lastSampleId: run.samples[run.samples.length - 1].id,
      },
    });
  }

  // A turn made on short pieces: the dropped runs that chain from one kept run
  // to the next through the network were ridden through, and are merged like
  // any kept run. See passageRule.ts.
  const throughPassage = passageAdmits(
    assessed.map(({ run, assessment }) => ({
      segmentId: run.segmentId,
      direction: run.direction,
      startedMs: Date.parse(run.samples[0].recordedAt),
      endedMs: Date.parse(run.samples[run.samples.length - 1].recordedAt),
      fixes: run.samples.length,
      qualified: assessment.qualified,
    })),
    segmentRows,
  );
  assessed.forEach(({ run, segment, assessment, mergeable }, i) => {
    if (assessment.qualified || throughPassage.has(i)) qualifying.push(mergeable);
    else rejected.push({ run, segment, assessment });
  });

  // Filled in after the loop because the stitched reach isn't known until every
  // run has been seen.
  const discards: DiscardedRun[] = rejected.map(({ run, segment, assessment }) => {
    const reach = reachByKey.get(keyFor(segment.id, run.direction))!;
    const stitchedSpanM = Math.max(0, reach.to - reach.from);
    const stitchedFraction = segment.lengthM > 0 ? stitchedSpanM / segment.lengthM : 0;
    return {
      segmentId: segment.id,
      streetName: segment.streetName,
      kind: segment.kind,
      direction: run.direction,
      segmentLengthM: segment.lengthM,
      spanM: assessment.spanM,
      coverageFraction: assessment.coverageFraction,
      sampleCount: run.samples.length,
      runsOnSameSegment: reach.runs,
      stitchedSpanM,
      stitchedWouldQualify: qualifiesAt(stitchedSpanM, stitchedFraction),
      gapToPreviousRunS: gapByRun.get(run) ?? null,
    };
  });

  const positions: DemPosition[] = qualifying.flatMap((run) =>
    run.buckets.map((bucket) => ({
      segmentId: run.segment.id,
      direction: run.direction,
      distanceM: bucket.distanceM,
    })),
  );
  const dem = await ensureDemElevations(client, positions);
  // One number for the whole ride. There is no second mode to choose between
  // any more -- see anchorFit.ts for what was removed and why.
  //
  // Held in a local because the unanchored warning below needs the same list;
  // an earlier version rescanned every bucket of every qualifying run to
  // recompute a value it already had.
  const residualsM = collectAnchorResiduals(qualifying, dem);
  const anchorM = fitAnchor(residualsM);
  const demPoints = positions.filter((p) => dem.has(demKey(p))).length;
  if (anchorM == null) {
    // Distinguish the two causes, because they call for opposite responses: too
    // little terrain is a coverage problem, an implausible offset is a broken
    // ride.
    //
    // **Counted the way `fitAnchor` counts, and carrying the offset.** This read
    // `residualsM.length`, which is the UNFILTERED count, while `fitAnchor`
    // decides on the finite ones -- so a ride with five non-finite residuals out
    // of twelve was refused for having too few usable points and reported as
    // "implausible offset over 12 points", which is the other cause. It could
    // print the two exactly backwards.
    //
    // And main's warning carried the offset (`DEM offset -84.3m is
    // implausible`); an earlier version of this dropped it for a point count
    // while claiming in the comment that carrying the number was the point. How
    // far out the ride was is the actionable half, so both are here.
    const usable = residualsM.filter((r) => Number.isFinite(r));
    if (usable.length < MIN_POINTS_FOR_ANCHOR) {
      console.warn(
        `only ${usable.length} usable DEM points of ${residualsM.length}, merging unanchored`,
      );
    } else {
      const sorted = [...usable].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const offset =
        sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
      console.warn(
        `DEM offset ${offset.toFixed(1)}m is implausible over ${usable.length} points, merging unanchored`,
      );
    }
  }

  await mergeRuns(client, sessionId, qualifying, anchorM);

  return {
    matchedRuns: qualifying.length,
    discardedRuns: runs.length - qualifying.length,
    passageRuns: throughPassage.size,
    demOffsetM: anchorM,
    demPoints,
    rejectedSpikes: rejectedSpikes.length,
    rejectedSpeeds: rejectedSpeeds.length,
    discards,
  };
}
