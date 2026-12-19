# Isolation Proof

**Status:** runtime proof, synthetic data only. This document is the claim the
test supports, and the claim it does not.

The template already had tenant isolation *in code*: `org_id` columns,
`db/rls.sql`, and `set_config('property_os.organization_id', ...)` inside each
transaction in `lib/runtime-store.ts`. It had no runnable proof that the
database actually enforces that boundary. This harness is that proof.

Run it with a throwaway local Postgres (never a client database):

```bash
createdb property_portal_isolation

ADMIN_DATABASE_URL=postgres://postgres:postgres@localhost:5432/property_portal_isolation \
DATABASE_URL=postgres://property_os_owner:isolation_owner_pw@localhost:5432/property_portal_isolation \
APP_DATABASE_URL=postgres://property_os_app:isolation_app_pw@localhost:5432/property_portal_isolation \
npm run test:isolation
```

Then prove the proof can fail:

```bash
# same environment variables
npm run test:isolation:mutation
```

Windows PowerShell uses the same variables with `$env:NAME="value"` on separate
lines. A second run against the same database needs `ISOLATION_RESET=1`
(`$env:ISOLATION_RESET="1"`), because the fixtures are deliberately not
idempotent: a proof that can merge two fixture sets can hide a leak.

CI runs both commands in `.github/workflows/ci.yml` (`isolation-proof` job) on a
`postgres:16` service container. No secrets, no remote database, no client row.

## Reference export and delete paths

The repository had no tenant export or tenant delete route. The harness therefore
implements both as reference paths so the DPA promise has a tested shape:

- **Export** reads every tenant table inside one org transaction and writes
  JSONL (`{ table, row }` per line). A production route should call the same
  transaction scope and stream the file; it must not read from the base pool.
- **Delete** removes child rows parent-last, then the `organizations` row. The
  order is in `DELETE_ORDER`; the proof fails if a table in `TENANT_TABLES` is
  missing from that list, so a new table cannot silently survive offboarding.

These are harness implementations, not a claim that the Next.js app already
exposes them. They are the code the app should adopt before a client asks for
export or deletion.

## What is proven

Two synthetic organizations, **A** and **B**, are seeded with one row in every
tenant table. Six tables carry the row-by-row assertions:

| Table | Product meaning |
|---|---|
| `properties` | the property record |
| `listing_drafts` | the listing draft (the schema has no `listings` table) |
| `inquiries` | renter inquiries |
| `support_tickets` | support tickets |
| `agent_runs` | agent runs |
| `notification_deliveries` | the owner notification outbox |

The proof asserts, in order:

1. **Read isolation.** Connected as org A, zero rows of org B are visible in
   all six tables, and vice-versa. The positive control also proves A can read
   its own rows, so a broken tenant context cannot pass as "isolated".
2. **Explicit id lookup.** A direct `where id = '<B row>'` as A returns zero.
   RLS filters the row; the test does not rely on an application-side 404.
3. **Fail closed.** With no tenant transaction open, every protected table
   returns zero rows on every pooled connection. A missing `set_config` is not
   a cross-tenant read.
4. **Pooling.** Sixteen interleaved A/B transactions run across a four-connection
   pool and each one sees only its own tenant. This is the failure mode the
   architecture report names: a pooled connection that keeps a stale GUC.
5. **Write isolation.** A inserts one inquiry; B cannot read, update or delete
   it by id. A cannot insert a row whose `organization_id` is B: the policy's
   `WITH CHECK` raises SQLSTATE `42501`.
6. **Export.** The tenant export path writes JSONL for A. Every row belongs to A
   (or, for property-child tables, to A's property), the file contains no `org-b`
   marker, and the expected rows are present. B gets the symmetric assertion.
7. **Delete.** The reference delete path removes A's child rows parent-last,
   then A's `organizations` row (all 20 tenant tables), leaves zero orphan rows,
   and leaves B's row counts and exports unchanged. The write-isolation row is
   gone too.
8. **Mutation.** `npm run test:isolation:mutation` removes
   `FORCE ROW LEVEL SECURITY` from every tenant table, requires the same read
   assertions to fail with `Isolation breach`, then restores the flag and
   requires them to pass again.

Two secondary checks keep the proof honest:

- The connection role is `NOSUPERUSER`, `NOBYPASSRLS`, and owns the tables. The
  proof runs as the owner on purpose so `FORCE ROW LEVEL SECURITY` is the thing
  under test. A superuser or a `BYPASSRLS` role is rejected before assertions.
- `assertSchemaCoverage` fails if any new public table has an `organization_id`
  or `property_id` column but is missing from the fixture, export and delete
  lists. A new tenant table cannot be silently outside the proof.

## What is still unproven

- **A real deployment.** This proves the schema and policies on a local
  Postgres 16 service container. It does not prove a managed provider, its
  connection proxy, its backup/restore path, or its migration history.
- **Production connection pooling.** The proof exercises one Node process with
  `postgres.js` and four connections. A transaction-mode pooler (PgBouncer,
  Supabase pooler) has different session semantics. The `set_config(..., true)`
  pattern should survive it, but that is a deployment test, not this one.
- **Runtime role separation.** The proof's main role owns the tables. The
  template also requires the production `DATABASE_URL` role to be a non-owner
  `NOSUPERUSER NOBYPASSRLS` role; `npm run db:rls:smoke` checks that. This proof
  checks the `FORCE RLS` leg, which is the leg that protects an owner connection.
  Run both before treating isolation as production-ready.
- **Migrations.** The proof applies `db/schema.sql` and `db/rls.sql` from empty.
  It does not prove that `db/002`, `db/003`, `db/004` and a future migration
  preserve every policy on an existing database.
- **Backup restore.** A restored database must be re-proven. The architecture
  report's quarterly restore drill is the right place to rerun this suite.
- **Application paths.** The test drives the database contract directly, not
  every route handler. A route that reads before `set_config` is still a code
  review target; RLS will not save a query that runs under the wrong role if
  that role owns the tables with `FORCE` removed.
- **Chatwoot, Meta, R2 and Vercel.** Those are separate objects with separate
  isolation semantics, outside this database proof.

## The exact failure vocabulary

- `Isolation breach: ...` means cross-tenant data was visible or writable.
- `Proof failure: ...` means the proof itself could not establish its
  precondition (wrong role, missing fixture, empty export, delete count).

The mutation check requires an `Isolation breach`, not merely a non-zero exit,
so a broken connection cannot be mistaken for a caught regression.

## The two ways this test can rot

1. **A new tenant table is added and the lists are not updated.** The schema
   audit catches a table with `organization_id` or `property_id` that is not in
   `TENANT_TABLES`; the proof fails until a fixture, export assertion and delete
   assertion exist. If someone deletes `assertSchemaCoverage`, the proof goes
   back to covering only the tables it remembers.
2. **The mutation job stops running.** A green `test:isolation` says nothing
   about whether it can fail. If `test:isolation:mutation` is removed from CI,
   or is not a required check on `main`, `FORCE ROW LEVEL SECURITY` can be
   dropped and the ordinary suite can still pass for a non-owner role. Both jobs
   must be required checks; the mutation job is the only evidence that the proof
   detects the regression.

A third, quieter rot is a `DATABASE_URL` that points at a superuser or a
non-owner role. The role check fails loudly rather than letting the proof pass
for the wrong reason.

## Schema findings from this work

These are reported, not hidden by weakening an assertion.

1. **Three child tables have no `organization_id`.** `units`,
   `knowledge_articles` and `listing_drafts` are isolated transitively through
   `property_os_property_in_current_org(property_id)`. That policy works and is
   proven. The risk is structural: a future query that reaches those tables
   without their property parent has no org column to filter on. Keep the
   property-parent join mandatory, or denormalize `organization_id` later.
2. **`inquiries` and `support_tickets` reference `properties(id)`, not
   `(id, organization_id)`.** RLS enforces the row's own `organization_id`, so
   there is no read leak. But org A can insert a row with `organization_id = A`
   and `property_id` set to a guessed B property id; deleting B's property then
   cascades A's row away. This is a cross-tenant integrity gap, not a
   cross-tenant read. The fix is a composite FK
   `(property_id, organization_id) references properties(id, organization_id)`
   plus the matching unique index, mirroring
   `weekly_metric_observations`. This proof does not test that insert because
   the current schema permits it; it is listed here as a finding.
3. **`notification_events` has the same shape.** It enforces
   `organization_id` but its `notification_id` FK is not composite. A row can
   reference another org's delivery id while keeping its own org. Same fix:
   composite FK to `notification_deliveries(id, organization_id)`.
4. **`organizations` uses its primary key as the tenant column.** That is
   correct in `db/rls.sql` and is asserted; it just means the generic
   `organization_id` assumption does not apply to that one table.

None of these is a read leak today. They are integrity findings that should be
fixed before a shared database holds two real clients.

## Files

- `scripts/lib/isolation-fixtures.mjs` — synthetic fixtures, table lists, ids.
- `scripts/lib/isolation-harness.mjs` — bootstrap, assertions, export, delete.
- `scripts/tenant-isolation-proof.mjs` — the runnable proof.
- `scripts/tenant-isolation-mutation.mjs` — the FORCE RLS mutation check.
- `.github/workflows/ci.yml` — the `isolation-proof` job.

No file in this change contains a real client row, a real address, a real email,
a credential, or a production URL.
