# backend

Node/TypeScript + Express API backed by PostGIS.

## Setup

```
npm install
cp .env.example .env   # point DATABASE_URL at a Postgres+PostGIS database
psql "$DATABASE_URL" -f src/db/schema.sql
npm run dev
```

## Migrations

`src/db/schema.sql` is a fresh-install script — plain `create table`, so it
cannot be re-run against a database that already holds rides. Changes to an
existing database go in `src/db/migrations/`, applied in order and written to
be idempotent. Apply one in a single transaction, so it lands whole or not at
all:

```
npm run migrate -- src/db/migrations/<file>.sql            # prints it, runs nothing
npm run migrate -- src/db/migrations/<file>.sql --apply    # one transaction
psql "$DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 -f src/db/migrations/<file>.sql
```

Plain `psql -f` commits statement by statement: a migration that fails
halfway leaves its first half applied. (004 is one statement for that reason,
so it is whole either way.) A file ending `_undo.sql` reverses the migration
of the same number and is applied only by hand, to take that migration back.

Keep both in step: `schema.sql` for a new database, a migration for the live
one. A table either one creates enables its row level security, and nothing
grants to Supabase's API roles or PUBLIC: `npm test` fails anything else
("Security").

## Deploying

Railway, from this directory. Verify by probing `/health` for a `builtAt` that
changes with the image — during a rollout Railway reports the service healthy
and `/health` answers `ok` while the *old* container is still serving every
request, so neither is evidence that anything landed.

```
curl -s https://cyclingdataapp-backend-production.up.railway.app/health
```

Deploying is not the same as pushing. This service spent a stretch with no
GitHub connection at all, taking deploys only from `railway up --service
cyclingdataapp-backend`, which let the running server drift days behind `main`
without any signal that it had. If `git push` does not move `builtAt`, that
connection is the first thing to check.

## Backups

Supabase's free plan keeps no backups, so this PC does:

```
npm run backup
```

It takes about a minute and writes an archive (pg_dump's own compressed
format, about 10MB) and a manifest beside it, the same name plus `.json`, into
`Documents/CyclingDataApp-backups` (`BACKUP_DIR` to change it; never inside
this repository, since a backup is every ride's GPS fixes). It only reads
production, over two connections, both encrypted and checked: TLS, with
Supabase's certificate verified against Supabase's root ("Database
connection" below).
One read-only transaction holds a snapshot while every table's rows, a
fingerprint of its contents and its definition (columns, constraints,
indexes, triggers, policies, row security) are measured, and pg_dump copies
that same snapshot. Sequences are the one thing a snapshot does not hold:
pg_dump reads them a moment later, so a ride saving meanwhile leaves them
ahead of the rows, never behind, which is all a restore needs. The manifest
records the values the archive holds, and the largest id each one numbers.

Before it dumps anything it refuses, writing nothing, a database it could not
hold all of. It copies the public schema, so it fails when:

- public holds no app tables (a new, empty project, say);
- a table `src/db/schema.sql` creates is missing;
- a schema other than public and Supabase's own holds tables;
- a table the last backup held is gone. If it was dropped on purpose, say
  so: `npm run backup -- --dropped=<table>`.

The archive is then read back, every table's rows and every sequence's value
counted out of it, and kept as `cyclingdataapp-<time>.dump.untested`. Last it
runs the restore test, whose result renames it:

| file | what it is |
|---|---|
| `cyclingdataapp-<time>.dump` | a backup: its restore test passed |
| `cyclingdataapp-<time>.dump.untested` | not yet tested; `npm run backup -- --no-restore-test` leaves it so |
| `cyclingdataapp-<time>.dump.failed` | not a backup: its archive check failed (the backup's output says why; no manifest) or its restore test did (the manifest's `restoreTests` says why) |
| `cyclingdataapp-<time>.dump.partial` | not a backup: pg_dump stopped partway (it failed, or the backup was stopped); safe to delete |

Only a `.dump` is a backup. The restore test on its own:

```
npm run backup:restore-test -- [archive]     # default: the newest .dump
```

That starts a throwaway PostgreSQL on this PC (a temp folder, 127.0.0.1 only,
a random password), restores the archive into it, measures every table there
the same way, checks rows, fingerprints, definitions and sequence values
against the manifest, then stops that server and deletes its folder. Each
result joins the manifest's `restoreTests`, oldest first, and an untested or
failed archive is renamed by it. A failure after a pass leaves a `.dump` a
backup, recorded beside the pass, unless the archive's bytes have changed
since; then it becomes `.dump.failed`. It runs with no database address in
its environment and refuses to start if one is set, and drops the shell's
`PG*` settings, so it can never reach production. Its folder,
`%TEMP%/cyclingdataapp-throwaway-restore-test-*`, is deleted on Ctrl-C or a
closed window too. A run killed outright (Task Manager, a crash) leaves its
server running behind its password, and the next restore test stops it and
deletes the folder.

`npm run eval:backup` runs both for real, in each situation the review of
2026-10-25 broke them, against a stand-in for production built from the newest
backup (TLS on, a certificate from Git for Windows' openssl). It takes about
two minutes and reaches no database but its stand-in. The scripts are in
`src/scripts`: `backupDatabase.ts`, `restoreDrill.ts`, `throwawayServer.ts`,
`backupFormat.ts`, `evalBackup.ts`.

**The tools, once per PC.** pg_dump must be the server's major version (17)
or newer, and the restore test needs a PostgreSQL server with PostGIS. Neither
is installed: EDB's portable zip and the PostGIS bundle are unpacked into
`%LOCALAPPDATA%/CyclingDataApp/pgsql-17` (`PG_BIN` points elsewhere). Nothing
runs in the background, and deleting that folder removes them. From Git Bash
(Windows' own `tar` reads zips; PostGIS goes in without overwriting, since 7
of its DLLs are the same libraries EDB ships, OpenSSL and zlib among them):

```
cd /tmp
curl -LO https://get.enterprisedb.com/postgresql/postgresql-17.11-2-windows-x64-binaries.zip
curl -LO https://download.osgeo.org/postgis/windows/pg17/postgis-bundle-pg17-3.6.2x64.zip
curl -LO https://download.osgeo.org/postgis/windows/pg17/postgis-bundle-pg17-3.6.2x64.zip.md5
md5sum postgis-bundle-pg17-3.6.2x64.zip; cat postgis-bundle-pg17-3.6.2x64.zip.md5   # the same
T="$LOCALAPPDATA/CyclingDataApp/pgsql-17"; mkdir -p x1 x2 "$T"
/c/Windows/System32/tar.exe -xf postgresql-17.11-2-windows-x64-binaries.zip -C x1 pgsql/bin pgsql/lib pgsql/share
/c/Windows/System32/tar.exe -xf postgis-bundle-pg17-3.6.2x64.zip -C x2 postgis-bundle-pg17-3.6.2x64/bin postgis-bundle-pg17-3.6.2x64/lib postgis-bundle-pg17-3.6.2x64/share
for d in bin lib share; do cp -rn x1/pgsql/$d/. "$T/$d/"; done
for d in bin lib share; do cp -rn x2/postgis-bundle-pg17-3.6.2x64/$d/. "$T/$d/"; done
"$T/bin/pg_dump.exe" --version     # pg_dump (PostgreSQL) 17.11
```

EDB's zip has no published checksum and its programs are unsigned
(`Get-AuthenticodeSignature` says NotSigned); what vouches for it is the HTTPS
download from EDB's own server. Set up this way 2026-10-25: 2,995 files,
417MB (this PC's copy also keeps the two projects' licence files).

**Restoring for real** is never scripted: it writes to a database, and which
one is a decision. Take the newest `.dump` (its manifest's `restoreTests` holds
a pass). Into a new, empty database (a new Supabase project, say), the way the
restore test does it, from Git Bash (the tools are not on PATH):

```
PG="$LOCALAPPDATA/CyclingDataApp/pgsql-17/bin"
"$PG/pg_restore.exe" --list "<archive>" | grep -v -E '^[0-9]+; +[0-9]+ +[0-9]+ +SCHEMA - public ' > restore.list
"$PG/pg_restore.exe" --no-owner --no-privileges --exit-on-error --use-list=restore.list --dbname="<new database's URL>" "<archive>"
```

The list leaves out `CREATE SCHEMA public`, which every database already has.
Tested against PostgreSQL 17.11 with PostGIS 3.6.2 (every restore test); not
yet against a new Supabase project.

Into a new Supabase project, close it to the API's roles first ("Security").
The archive carries each table's row level security, but `--no-privileges`
leaves the grants to the new project, whose default privileges give `anon` and
`authenticated` everything on every table the restore creates. So before
`pg_restore`, run these three statements in the new project (its SQL editor,
or `psql`), the same three 004 ends with:

```
alter default privileges for role postgres in schema public revoke all on tables    from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated;
```

Every table the restore then creates starts closed, including any a migration
after 004 added. Afterwards, `npm run eval:security` with `DATABASE_URL`
pointing at the new project must pass.

## Database connection: encrypted and checked

Every connection from this backend to Supabase is TLS, its certificate checked
twice: the chain against Supabase's own root, and the host name against the
certificate (libpq calls this verify-full). Until 2026-11-28 the server's pool
sent everything in the clear: every query and row, GPS fixes included, between
Railway and Supabase. The pooler's login (SCRAM) kept only the password itself
out of reach.

- `src/db/databaseTls.ts` holds the rule, by where `DATABASE_URL` points.
  Supabase (a host under supabase.com or supabase.co) gets TLS checked against
  Supabase's root; this machine (localhost, 127.0.0.1, ::1) gets what its URL
  says, for the evals' throwaway servers; anywhere else is refused at start.
  A TLS setting in `DATABASE_URL` (`sslmode`, `ssl`, `sslrootcert` and the
  like) is dropped with a warning in the log, because node-postgres lets the
  URL's settings override the code's: `sslmode=no-verify` there would quietly
  switch the check off. `PGSSLMODE` in the environment cannot either. A `host`
  or `hostaddr` in the URL's query is refused. With no `DATABASE_URL` (or an
  empty one), node-postgres takes the host from `PGHOST`, and that host is
  judged by the same rule.
- `src/db/supabaseCa.ts` pins the root, "Supabase Root 2021 CA": the "Server
  root certificate" the dashboard offers (Database settings, SSL
  configuration), and the root the pooler itself sends. No public trust store
  carries it. It expires 2031-04-26, and the pooler's own certificate
  2030-03-11. Before then, download the new root from the dashboard, replace
  the PEM and its fingerprint, and run `npm run eval:tls`.
- `pool.ts` follows the rule, and so does the backup: `pg_dump` runs with
  `PGSSLMODE=verify-full` and the root written to a temporary file (libpq
  reads a root only from a file). The backup also refuses a connection whose
  socket is not encrypted, or, to Supabase, not verified.
- `/health` reports what each connection the server opened turned out to be,
  read from its socket rather than from the settings:
  `"database": {"verified": 4, "unverified": 0, "plain": 0, "protocols":
  ["TLSv1.3"]}`. The other two counts should stay 0. The server's start-up log
  line says the same.

**When the check fails, the connection fails.** node-postgres and libpq never
fall back to plain text, or to an unchecked connection, once TLS is asked for.
If the check fails, every new connection is refused with Node's reason
(`SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_GET_ISSUER_CERT` or
`ERR_TLS_CERT_ALTNAME_INVALID`). That happens if Supabase signs under a new
root or intermediate before 2031 without warning, or if something between
Railway and Supabase answers in its place. Connections already open carry on
until they close. The server keeps running:
- its start-up log line says which connections failed to open, and why;
- `/health` still answers `ok: true` (it makes no query), with `verified` 0;
- every request that needs the database answers 500, so the map draws
  nothing.

`npm run eval:tls` names the cause. The fix is the expiry procedure above:
download the root from the dashboard, replace the PEM and the fingerprint in
`src/db/supabaseCa.ts`, run `npm test` and `npm run eval:tls`, and deploy.
Reverting this change instead would bring the map back sooner, unencrypted.

```
npm run eval:tls   # read-only, production: are the connections to Supabase encrypted and checked?
```

`eval:tls` checks, against production:
- `pool.ts`'s connection is TLS and verified, its chain ending at the pinned
  root;
- a handshake written without pg, trusting only the pinned root, verifies too;
- `pool.ts`'s own TLS settings with the pin taken out, or asked for another
  host name, are refused, so a loosened setting shows up here;
- `pg_dump`'s settings connect through `psql`, and refuse another root, and the
  pooler's address in place of its name;
- nothing in the chain expires within 30 days (a note from a year out);
- the deployed server's `/health` counts every connection it opened as
  verified.

It exits 1 on any failure. A server built before 2026-11-28 reports no count,
and fails the last check.

## Security

Supabase serves every project's `public` schema through its Data API, acting
as `anon` for anyone holding the project's anon key (public by design: it is
meant to ship in apps) and as `authenticated` for a signed-in user. Supabase
gives both roles everything on every table, sequence and function made in
`public`, and relies on row level security to stop them. Until migration 004
nothing did: both could read every ride's GPS fixes and delete or truncate
everything. Nothing ever used that (2026-10-25: no statement in
`pg_stat_statements` ran as either role), and the Data API has been off since
2026-10-25, which closed it from outside in the meantime.

Since 004 (`src/db/migrations/004_row_level_security.sql`, which says why each
part is there):

- every table of ours has row level security on, with no policies, so no row
  is visible to either role;
- neither role holds any privilege on any table or sequence of ours, nor does
  PUBLIC, which every role is a member of. Row level security alone would
  leave TRUNCATE, REFERENCES, TRIGGER and the sequences open;
- `postgres`'s default privileges in `public` give them nothing, so a table or
  sequence a later migration creates starts closed. That migration still
  enables the table's row level security;
- functions are PostgreSQL's exception. Every new function is executable by
  PUBLIC by a default that only a change for every schema at once could
  remove, which would also strip it from the functions of any extension
  installed later. So a function of ours closes itself:
  `revoke execute on function public.<name>(<args>) from public;` right after
  it is created.

`src/db/rowSecurity.test.ts` holds `schema.sql` and the migrations, read in
order, to that at every commit. It fails:
- a table created, or re-created, or switched off, without its row level
  security enabled after;
- any grant to `anon`, `authenticated` or PUBLIC;
- a function created without EXECUTE revoked from PUBLIC after it.

The backend is unaffected. It connects as `postgres`, which owns every table
(row level security does not apply to an owner) and holds BYPASSRLS.
`service_role`, Supabase's admin key, keeps full access by Supabase's design;
the app has never held that key.

```
npm run migrate -- src/db/migrations/004_row_level_security.sql --apply        # close the live database
npm run migrate -- src/db/migrations/004_row_level_security_undo.sql --apply   # reopen it: only to take 004 back
npm run eval:security             # read-only, the live database: is anything of ours open?
npm run eval:security-migration   # 004, its undo and schema.sql, proven on a stand-in (about a minute and a half)
```

004 is one statement, so it lands whole or not at all, whatever runs it. It
waits at most 5 seconds for each table's lock and gives up rather than hold
the app's queries behind it. A backup's `pg_dump` holds every table's lock for
its minute, so don't apply 004 during a backup; if it gives up, run it again.

`eval:security` reads the catalog in one read-only transaction over TLS:
- every table of ours has row level security;
- the API's roles may do nothing to anything of ours: tables, views and
  sequences, column privileges included, and functions;
- the default privileges of the role that owns our tables give them nothing;
- three of Supabase's own advisor rules, copied into `src/scripts/splinter/`,
  flag nothing of ours.

"Ours" is everything in `public` that no extension owns. It exits 1 on any
failure.

What the Security Advisor in Supabase's dashboard lists, and why (read
2026-11-28 through the Supabase MCP server):

- **0008, RLS Enabled No Policy (INFO)**, on our eight tables. This is the
  intended state: no row reaches the API.
- **0014, Extension in Public (WARN)**: PostGIS is installed in `public`.

While the Data API is off, that is all: its exposure rules (0013, 0028, 0029)
flag only what the API serves. `eval:security`'s copies of the rules take
`public` as exposed when no setting says otherwise, so it still notes 0013 on
`spatial_ref_sys`, which is what the advisor would list, with 0028 and 0029 on
PostGIS's `st_estimatedextent` (a security definer function `anon` may call),
if the API were switched on. All of these belong to PostGIS, which
`supabase_admin` installed: it owns them and made their grants, so nothing
`postgres` runs can change them. Moving PostGIS out of `public` would mean
dropping every geometry column. The Data API being off is what keeps them from
the outside; leave it off. Through the API, every table answers 503
`PGRST002` with no data (checked 2026-11-28 with the anon key).

`eval:security-migration` builds a throwaway PostgreSQL set up as Supabase
sets up a project, with the roles, their powers and both roles' default
privileges as read from production on 2026-11-22. On it, it runs:
1. `schema.sql` on plain PostgreSQL, before those roles exist, then on the
   Supabase-like database, where it must come out closed;
2. the undo, `004_row_level_security_undo.sql`, which must put back
   production's state before 004 grant for grant. `eval:security` must then
   fail it the way it failed production, and `anon` must be able to read,
   insert and truncate;
3. 004 against a table held as a backup holds it, which it must give up on
   within its lock timeout, and against a grant it cannot take back, which it
   must refuse, under `npm run migrate` and under plain `psql -f`; each time
   nothing may change;
4. 004, through `npm run migrate`, as `postgres`, then `pg_dump` with the
   backup's own arguments;
5. a table and a function created after 004: the table must start with no
   grant for the API's roles, and the function must be caught until EXECUTE
   is revoked from PUBLIC;
6. 004 again, which must change nothing;
7. the undo, which must restore the state before 004 exactly;
8. 004 once more.

At each step `anon`, `authenticated`, `postgres` and `service_role` each try
to read and write. The undo reopens everything to the anon key whenever the
Data API is on: it is only there to reverse 004 if something needs the API's
roles after all.

## Tests and evals

```
npm test                # gate tests: deterministic, no database, well under 2s
npm run eval:quality    # where the elevation model stands, against the live archive
npm run eval:smoothing  # eval: the zero-phase elevation smoother
npm run eval:linker     # eval: what folding a sidewalk does to the drawn map
npm run eval:passage    # eval: what the passage rule adds to the drawn map, judged by the 15 m witness
npm run eval:query-types  # eval: what every query returns, against the type the code declares
npm run eval:path       # eval: how a press-and-hold selection grows, on the stored rides
npm run eval:backup     # eval: the backup and its restore test, against a stand-in for production
npm run eval:security   # eval: whether Supabase's API roles can reach anything of ours (read-only)
npm run eval:security-migration  # eval: migration 004 and its undo, against a stand-in
npm run eval:rebuild-idle  # eval: a rebuild's transaction ends itself when left idle, on a throwaway server
npm run eval:tls        # eval: whether the connections to Supabase are encrypted and checked (read-only)
```

`npm test` runs Node's built-in test runner through tsx. It needs nothing but
the source, so it is safe on any checkout. The first six evals,
`eval:security` and `eval:tls` read the live database and write nothing;
`eval:backup`, `eval:security-migration` and `eval:rebuild-idle` reach no
database but the stand-in each builds and deletes ("Backups", "Security").

`npm run eval:rebuild-idle` exists because, on 2026-12-08, `verify-rebuild`'s
connection dropped 20 rides into its transaction and Supabase's pooler kept
the server side open: idle in transaction, holding locks on every model
table, with nothing to end it (the database's
`idle_in_transaction_session_timeout` is 0), until it was terminated by hand.
`rebuild-model` and `verify-rebuild` now open their transaction through
`beginRebuild` (`src/services/rebuildTransaction.ts`), which sets that limit
to two minutes for the transaction alone (`SET LOCAL`, so it never follows
the connection to the pooler's next client). The eval opens such a
transaction on a throwaway PostgreSQL with a 1 s limit and leaves it idle: it
exits 1 unless the server ends it and rolls it back, the same transaction
opened without the limit stays open (the control), and the limit is gone
after a committed rebuild.

`npm run eval:path` scores the fork rule of `GET /segments/path`
leave-one-ride-out: at every fork a stored ride passed, does the rule pick
the way that ride went, judged on the other rides' history? It exits 1
unless the rule as shipped beats both the least turn and the same rule
without its history, and also reports where
growth from every drawn line stops, what the 5 m snap buys, the route's
latency end to end in-process, and Ladders and Gold Camp Road against the
terrain model.

`npm run eval:query-types` asks the database for the column types of every
query under `src/` and checks each against the row type the code declares,
under the driver as `src/db/pgTypes.ts` configures it. The generic on
`db.query<T>` is an assertion node-postgres never sees, so this is the only
check that can tell a column declared `number` is arriving as text: the
compiler checks code against the declared type, and the tests feed it fixtures
built from that same declaration. It sends each statement as Parse + Describe
only, so nothing executes, not even an `INSERT ... RETURNING`, and the session
is read-only besides. Exits 1 on any lie; on any statement it could not
describe; on any query whose result is read but whose statement it cannot read
(built at runtime, or a Submittable such as `pg.Query`); on rows typed `any`
that the code reads; on a declared column that comes back under its
lower-cased name (an unquoted alias); when it finds no queries at all; and on
code the program runs that it cannot read, unless `ACCEPTED_OUTSIDE` in
`src/scripts/evalQueryTypes.ts` names it with why it is safe. One module is
named there today: osm-pipeline's `linkPlan.mjs`, which `evalLinkerFold.ts` runs
through a declaration file. An entry whose module is gone fails it too. **It
fails today, on purpose:** eleven `timestamptz` columns are declared `string`
and arrive as `Date` (see `context/session.md`). Run it after any change to a
query or a row type.

`npm run eval:linker` scores a **pipeline** decision by its effect on the
backend. `osm-pipeline/scripts/link_canonical.mjs` decides which segments are
match candidates, and this replays the real matcher, gate and stitcher over
every usable session with today's candidate set and again with the one the
frontage rule would produce — so "does folding these paths help, and what does
it cost" is answered before anything is written. Takes thresholds as an
argument (`npm run eval:linker 0.5,0.6,0.7`) and prints a per-line gained/lost
diff, because a net bucket count hides a street losing its line to a sidewalk
gaining one.

`npm run eval:passage` checks the passage rule (`src/services/passageRule.ts`).
The traversal gate keeps a run that covers 25 m or 70% of its segment. A turn
made on short pieces near a junction splits into runs too short for either,
so the turn was never drawn: ride 91 lost Costilla and Weber that way. The
rule keeps the runs the gate dropped between two it kept when they chain from
one to the other through the network, each leaving by the node the one before
it arrived at, or reaching it across at most 30 m of other pieces, within the
stitch window and never starting before the one before it has ended; a run of
two fixes or fewer is never kept, and an out-and-back counts when the ride
comes back through the node it turned at (ride 82 on Chamberlain). The slices
of a capped run meet at their cuts, as the matcher's `buildEndAdjacency` has
them, not at the run's end nodes, which every slice carries.

Who sees the rule: `processSession`, which writes the map, and `traceSession`,
which eval:passage, eval:gate, eval:heading, eval:heading-lines, eval:tangent
and eval:spikes replay (with the rule on unless an arm turns it off), call the
same function, and a parity test runs synthetic corners through both. On the 51 usable rides (2026-12-06)
the two keep the same number of runs through a passage on every ride, but
traceSession still skips production's speed filter (`rejectImpossibleSpeeds`),
so 5 rides replay some kept runs differently (ride 42 the most: 75 runs
written, 80 drawn). Six replays apply the gate alone, with no passage rule:
eval:linker, eval:coverage, eval:quality, eval:mixing, eval:smoothing and
diagnose-holes. And production draws an admitted run through the clamp to a
join, as it does any kept run, so it writes more than the eval's raw extents:
452.7 m for the 24 runs the rule adds, against 263.2 m raw.

The eval replays every usable ride with the gate alone and with the rule, and
judges what the rule adds with eval:gate's witness (`findPasses` at 15 m,
which never reads the rule). It exits 1 unless ride 91 comes out as measured
(#29808, #10248 and #21993 kept, #8098 refused), the rule and
`buildEndAdjacency` agree on which pieces meet in every ride's network,
nothing the gate draws is lost, the witness denies none of the added runs,
every line it calls a phantom is in `KNOWN_TURNS` with the inspection that
cleared it, and every line in `EXPECTED_REAL` is drawn.

`npm run eval:quality` reports three numbers, all asked of buckets rather than
raw samples, because the anchor correction is applied on the way into a bucket
and never written back onto the sample rows:

- **self-consistency** — one ride, one bucket, two passes at least five minutes
  apart. The ground cannot have moved, so any difference is the ride
  disagreeing with itself. Needs no second ride and no terrain model, which
  makes it the closest thing to a ground truth here.
- **cross-ride** — one bucket, every pass from two or more rides, as the spread
  about their mean. That mean is the value `mergeBuckets` actually draws, and
  one vote per pass is how it draws it.
- **terrain** — each bucket against the USGS 3DEP model, with production's own
  anchor applied and no second level removed. The only one of the three with a
  referent outside the archive, and the reason it exists: the other two are
  forms of the data agreeing with itself, which a systematically wrong ride can
  satisfy perfectly.

**It is a report, not a gate.** There is no second mode to compare against, so
nothing in it passes or fails; it exits non-zero only when a measure could not
be computed, or met a value that is not a number. Run it either side of a change
and compare by eye — that is what it is for, and the obvious use is a
`rebuild-model`, which recomputes every stored bucket and otherwise offers no
answer to "did that help?" beyond row counts.

Two cautions when comparing runs:

- Its terrain coverage is a floor. It uses the DEM values already cached in
  `segment_dem_elevations` and fetches nothing, while a rebuild calls
  `ensureDemElevations` and fills gaps in — so a rebuild can legitimately raise
  the terrain comparison count.
- Numbers from the older `eval:anchor` are **not** comparable to these. That
  script scored only buckets held out of its drift fit; with no fit there is
  nothing to hold out, so these populations are roughly twice the size.

## Endpoints

- `POST /sessions` — start a tracking session, returns `{ id, started_at }`
- `POST /sessions/:id/samples` — upload a batch of `{ recordedAt, lat, lon, elevationM, elevationSource, altitudeAccuracyM, headingDeg, speedMps, accuracyM }`. `elevationSource` is `"barometer"` or `"gps"`; it and `altitudeAccuracyM` are optional, so an older build of the app still uploads successfully and its samples land unlabelled.
- `POST /sessions/:id/end` — end the session; map-matches its samples to nearby segments and merges them into the running elevation model
- `GET /segments?minLon=&minLat=&maxLon=&maxLat=` — segments in a viewport, each with `directionalLines` (offset gradient geometry + color stops) ready for MapLibre
- `GET /segments/path?segmentId=&direction=&lon=&lat=[&atM=][&toSegmentId=&toDirection=&toLon=&toLat=[&toAtM=]][&grow=false][&avoid=id,id]`: the path a press-and-hold selection grows along, ahead from the pressed line in its own direction of travel: `pieces` (each with the map's own offset geometry in travel order, its data `source`, the `rule` that took it, and the rides behind it), `spans` (the slope of every stretch as the map colours it, with its height above the path's start, its rise and its rides), `stop` (why it ends: `end`, `fork` with its `branches` and the first 30 m of each, `gap`, `loop`, `limit`, or for a connection `joined` / `unreachable`; `aheadM` is how far past the selection's end, on ground with no data, that lies), and the colour `bands`. With a `to` point it first connects to it. A bad parameter is a 400. See `src/services/pathResponse.ts` for every field and `src/routes/segments.ts` for the three kinds of request.

See `src/services/segmentMatcher.ts`, `elevationAggregator.ts`, and
`gradientBuilder.ts` for the core algorithms, and `src/db/schema.sql` for the
data model. `segments` must be populated first — see `../osm-pipeline`.
