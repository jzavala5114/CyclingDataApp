// The one transaction a rebuild runs in, opened the same way by rebuild-model
// and verify-rebuild, so the dry run does what the real run will.
//
// Why the idle limit. On 2026-12-08 verify-rebuild's connection dropped 20
// rides into its transaction, and Supabase's pooler (session mode, port 5432)
// kept the server side alive: idle in transaction, holding RowExclusiveLock on
// every model table, with nothing to end it, since the database's
// idle_in_transaction_session_timeout is 0. It could never commit, but a ride
// ending meanwhile would have waited on its locks, and so would the real
// rebuild; it was ended by hand. With the limit, the server ends such a
// transaction itself, and that rolls it back.
//
// SET LOCAL, not SET: the pooler hands the same server connection to the next
// client, and a session setting would go with it. Two minutes is about eight
// times the longest wait inside a rebuild, one terrain-height request
// (demElevation.ts: a 15s timeout, then 1.1s before the next request).
export const REBUILD_IDLE_LIMIT = "2min";

/** Begins the rebuild's transaction and empties the model, ready for every
 * ride to be processed again. segment_pass_buckets goes with its matches (on
 * delete cascade). `idleLimit` is for the eval; a rebuild keeps the default. */
export async function beginRebuild(
  client: { query(text: string): Promise<unknown> },
  idleLimit: string = REBUILD_IDLE_LIMIT,
): Promise<void> {
  await client.query("begin");
  await client.query(`set local idle_in_transaction_session_timeout = '${idleLimit}'`);
  await client.query("delete from session_segment_matches");
  await client.query("delete from segment_coverage");
  await client.query("delete from segment_elevation_buckets");
}
