// Runtime isolation proof for the Property Intelligence OS template.
//
// The harness connects as the schema owner (NOSUPERUSER, NOBYPASSRLS) so that
// FORCE ROW LEVEL SECURITY is load-bearing. If the force flag is removed, the
// owner starts seeing every tenant, the proof fails, and the mutation check
// records that failure on purpose.
//
// It never runs against a remote host unless ALLOW_REMOTE_ISOLATION_DB=1, and
// it never creates a database. The database itself is supplied by the caller
// (a throwaway local Postgres or a CI service container).

import { readFile, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";
import {
  ORG_A,
  ORG_B,
  PROOF_TABLES,
  PROPERTY_CHILD_TABLES,
  TENANT_TABLES,
  expectedIdFor,
  fixtureFor,
  orgColumn,
  seedFixtures,
  WRITE_PROOF_ID
} from "./isolation-fixtures.mjs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function fail(message) {
  throw new Error(`Proof failure: ${message}`);
}

function breach(message) {
  throw new Error(`Isolation breach: ${message}`);
}

/** Only constant table names reach this function, never user input. */
function ident(name) {
  if (!/^[a-z_]+$/.test(name)) throw new Error(`Refusing unsafe identifier: ${name}`);
  return `"${name}"`;
}

function tableList() {
  return TENANT_TABLES.map((table) => `'${table}'`).join(", ");
}

function assertLocalDatabaseUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail(`${label} is not a valid Postgres URL.`);
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    fail(`${label} must be a postgres:// URL.`);
  }
  if (!LOCAL_HOSTS.has(parsed.hostname) && process.env.ALLOW_REMOTE_ISOLATION_DB !== "1") {
    fail(
      `${label} points at ${parsed.hostname}. This proof is for a throwaway local database. ` +
        "Set ALLOW_REMOTE_ISOLATION_DB=1 only if you are certain it is disposable."
    );
  }
}

export function connect(rawUrl, max = 4) {
  assertLocalDatabaseUrl(rawUrl, "DATABASE_URL");
  return postgres(rawUrl, {
    max,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: false
  });
}

export function connectAdmin(rawUrl) {
  assertLocalDatabaseUrl(rawUrl, "ADMIN_DATABASE_URL");
  // A single connection keeps SET ROLE session-scoped for the schema apply.
  return postgres(rawUrl, { max: 1, idle_timeout: 0, connect_timeout: 10, onnotice: false });
}

function quotedLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function createRoles(adminSql, ownerPassword, appPassword) {
  const roles = [
    ["property_os_owner", ownerPassword],
    ["property_os_app", appPassword]
  ];

  for (const [roleName, password] of roles) {
    const existing = await adminSql`select 1 from pg_roles where rolname = ${roleName}`;
    const passwordClause = `password ${quotedLiteral(password)}`;
    const ddl =
      existing.length === 0
        ? `create role ${roleName} login ${passwordClause} nosuperuser nobypassrls`
        : `alter role ${roleName} with login ${passwordClause} nosuperuser nobypassrls`;
    await adminSql.unsafe(ddl).simple();
  }
}

async function resetPublicSchema(adminSql) {
  await adminSql
    .unsafe(`
      drop schema if exists public cascade;
      create schema public authorization property_os_owner;
      grant all on schema public to property_os_owner;
    `)
    .simple();
}

async function applySchemaFiles(adminSql) {
  const schema = await readFile(new URL("../../db/schema.sql", import.meta.url), "utf8");
  const rls = await readFile(new URL("../../db/rls.sql", import.meta.url), "utf8");

  const connection = await adminSql.reserve();
  try {
    await connection.unsafe("set role property_os_owner").simple();
    await connection.unsafe(schema).simple();
    await connection.unsafe(rls).simple();
  } finally {
    await connection.unsafe("reset role").simple().catch(() => {});
    await connection.release();
  }
}

async function grantAppRole(adminSql) {
  await adminSql
    .unsafe(`
      grant usage on schema public to property_os_app;
      grant select, insert, update, delete on all tables in schema public to property_os_app;
      grant usage, select on all sequences in schema public to property_os_app;
      grant execute on all functions in schema public to property_os_app;
    `)
    .simple();
}

async function verifyRls(adminSql) {
  const rows = await adminSql.unsafe(`
    select c.relname, c.relrowsecurity, c.relforcerowsecurity
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (${tableList()})
    order by c.relname
  `);

  const seen = new Set(rows.map((row) => row.relname));
  const missing = TENANT_TABLES.filter((table) => !seen.has(table));
  if (missing.length) fail(`Missing tenant tables after schema apply: ${missing.join(", ")}`);

  const weak = rows.filter((row) => !row.relrowsecurity || !row.relforcerowsecurity);
  if (weak.length) {
    fail(`RLS is not enabled and forced for: ${weak.map((row) => row.relname).join(", ")}`);
  }

  const policies = await adminSql.unsafe(`
    select tablename, count(*)::int as count
    from pg_policies
    where schemaname = 'public'
    group by tablename
  `);
  const policyMap = new Map(policies.map((row) => [row.tablename, row.count]));
  const noPolicy = TENANT_TABLES.filter((table) => !(policyMap.get(table) > 0));
  if (noPolicy.length) fail(`No RLS policy on: ${noPolicy.join(", ")}`);
}

/**
 * A new table with organization_id or property_id is a new tenant boundary.
 * If it is not in TENANT_TABLES, the fixtures and export would silently miss
 * it. This audit fails loudly instead.
 */
export async function assertSchemaCoverage(adminSql) {
  const rows = await adminSql.unsafe(`
    select distinct c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join information_schema.columns col
      on col.table_schema = 'public' and col.table_name = c.relname
    where n.nspname = 'public'
      and c.relkind = 'r'
      and col.column_name in ('organization_id', 'property_id')
    order by c.relname
  `);
  const known = new Set(TENANT_TABLES);
  const unclassified = rows.map((row) => row.relname).filter((name) => !known.has(name));
  if (unclassified.length) {
    fail(
      `Tenant-shaped tables are missing from TENANT_TABLES: ${unclassified.join(", ")}. ` +
        "Add a fixture, an export row and a delete assertion before trusting isolation."
    );
  }
}

async function countTenantRows(adminSql) {
  let total = 0;
  for (const table of TENANT_TABLES) {
    const rows = await adminSql.unsafe(`select count(*)::int as count from ${ident(table)}`);
    total += rows[0]?.count ?? 0;
  }
  return total;
}

/**
 * Create the roles, schema and RLS policies in an empty throwaway database.
 * Applying the files is idempotent; tenant rows are not. A non-empty database
 * requires ISOLATION_RESET=1 so a rerun can never merge two fixture sets.
 */
export async function ensureIsolationDatabase({
  adminSql,
  ownerPassword = process.env.ISOLATION_OWNER_PASSWORD || "isolation_owner_pw",
  appPassword = process.env.ISOLATION_APP_PASSWORD || "isolation_app_pw",
  reset = false
}) {
  await createRoles(adminSql, ownerPassword, appPassword);

  const existing = await adminSql`select to_regclass('public.organizations') as table_name`;
  if (!reset && existing[0]?.table_name) {
    const existingRows = await countTenantRows(adminSql);
    if (existingRows > 0) {
      fail(
        "The database is not empty. Set ISOLATION_RESET=1 to drop and rebuild the public schema " +
          "in a throwaway database."
      );
    }
  } else {
    await resetPublicSchema(adminSql);
  }

  await applySchemaFiles(adminSql);
  await grantAppRole(adminSql);
  await verifyRls(adminSql);
  await assertSchemaCoverage(adminSql);
}

/** Connect as the schema owner and prove FORCE RLS actually binds that role. */
export async function assertOwnerRuntime(sql) {
  const roleRows = await sql`select current_user as role_name`;
  const roleName = roleRows[0]?.role_name;
  if (!roleName) fail("Could not read current_user.");

  const attrs = await sql`select rolsuper, rolbypassrls from pg_roles where rolname = ${roleName}`;
  if (!attrs[0]) fail(`Role ${roleName} is not visible in pg_roles.`);
  if (attrs[0].rolsuper) fail(`DATABASE_URL uses superuser ${roleName}; RLS can be bypassed.`);
  if (attrs[0].rolbypassrls) fail(`DATABASE_URL uses BYPASSRLS role ${roleName}; RLS can be bypassed.`);

  const notOwned = await sql.unsafe(`
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (${tableList()})
      and c.relowner <> (select oid from pg_roles where rolname = current_user)
    order by c.relname
  `);
  if (notOwned.length) {
    fail(
      `DATABASE_URL role ${roleName} does not own ${notOwned.map((row) => row.relname).join(", ")}. ` +
        "This proof deliberately runs as the owner so FORCE ROW LEVEL SECURITY is load-bearing. " +
        "The non-owner runtime role is covered by npm run db:rls:smoke."
    );
  }
}

export async function withOrg(sql, orgId, run) {
  return sql.begin(async (tx) => {
    await tx`select set_config('property_os.organization_id', ${orgId}, true)`;
    return run(tx);
  });
}

async function idsAs(sql, orgId, table) {
  return withOrg(sql, orgId, async (tx) => {
    const rows = await tx.unsafe(`select id from ${ident(table)} order by id`);
    return rows.map((row) => row.id);
  });
}

/**
 * Assertions 1 and 2: as A, zero B rows are visible in all six tables; the
 * positive control proves A still sees its own rows. A null context fails
 * closed, and interleaved pooled transactions never inherit each other's GUC.
 */
export async function assertReadIsolation(sql) {
  const fixtures = { [ORG_A]: fixtureFor(ORG_A), [ORG_B]: fixtureFor(ORG_B) };

  for (const table of PROOF_TABLES) {
    const aId = expectedIdFor(table, fixtures[ORG_A]);
    const bId = expectedIdFor(table, fixtures[ORG_B]);

    const aRows = await idsAs(sql, ORG_A, table);
    if (!aRows.includes(aId)) fail(`org A cannot read its own ${table} row ${aId}.`);
    if (aRows.includes(bId)) breach(`org A can read org B's ${table} row ${bId}.`);

    const bRows = await idsAs(sql, ORG_B, table);
    if (!bRows.includes(bId)) fail(`org B cannot read its own ${table} row ${bId}.`);
    if (bRows.includes(aId)) breach(`org B can read org A's ${table} row ${aId}.`);

    const crossLookup = await withOrg(sql, ORG_A, async (tx) => {
      const rows = await tx.unsafe(`select id from ${ident(table)} where id = $1`, [bId]);
      return rows.length;
    });
    if (crossLookup !== 0) breach(`org A resolved org B's ${table} row by id.`);

    if (table !== "listing_drafts") {
      const orgs = await withOrg(sql, ORG_A, async (tx) => {
        const rows = await tx.unsafe(`select distinct ${ident(orgColumn(table))} as org from ${ident(table)}`);
        return rows.map((row) => row.org);
      });
      const foreign = orgs.filter((value) => value !== ORG_A);
      if (foreign.length) breach(`org A sees ${table} rows belonging to ${foreign.join(", ")}.`);
    } else {
      const propertyIds = await withOrg(sql, ORG_A, async (tx) => {
        const rows = await tx.unsafe(`select distinct property_id from ${ident(table)}`);
        return rows.map((row) => row.property_id);
      });
      const foreign = propertyIds.filter((value) => value !== fixtures[ORG_A].ids.property);
      if (foreign.length) breach(`org A sees ${table} rows for foreign properties: ${foreign.join(", ")}.`);
    }
  }
}

/** With no tenant transaction open, every protected table must return zero. */
export async function assertNoContextFailsClosed(sql) {
  for (const table of PROOF_TABLES) {
    const results = await Promise.all(
      Array.from({ length: 4 }, () => sql.unsafe(`select count(*)::int as count from ${ident(table)}`))
    );
    for (const rows of results) {
      if ((rows[0]?.count ?? 0) !== 0) {
        breach(`a pooled connection without tenant context can read ${table}.`);
      }
    }
  }
}

/** Interleave A and B transactions across the pool and prove no context bleed. */
export async function assertPooledContextIsolation(sql) {
  const jobs = [];
  for (let index = 0; index < 16; index += 1) {
    const orgId = index % 2 === 0 ? ORG_A : ORG_B;
    jobs.push(
      withOrg(sql, orgId, async (tx) => {
        const rows = await tx.unsafe(`select id from ${ident("properties")} order by id`);
        return { orgId, ids: rows.map((row) => row.id) };
      })
    );
  }

  const results = await Promise.all(jobs);
  for (const result of results) {
    for (const id of result.ids) {
      if (!id.startsWith(`${result.orgId}-`)) {
        breach(`pooled ${result.orgId} transaction saw ${id}.`);
      }
    }
  }
}

/**
 * Assertion: A writes one row; B cannot read, update or delete it by id.
 * WITH CHECK also refuses a row whose organization_id belongs to B.
 */
export async function assertWriteIsolation(sql) {
  const fxA = fixtureFor(ORG_A);

  await withOrg(sql, ORG_A, async (tx) => {
    await tx`
      insert into inquiries (
        id, organization_id, property_id, status, requester_name, requester_email,
        rental_window, message_private, sanitized_summary, owner_approval_required
      ) values (
        ${WRITE_PROOF_ID}, ${ORG_A}, ${fxA.ids.property}, 'owner-review',
        'Synthetic Write Probe', 'write-probe@example.test', 'synthetic',
        'Synthetic write probe for the isolation proof.', 'Synthetic write probe.', true
      )
    `;
  });

  const bRead = await withOrg(sql, ORG_B, async (tx) => {
    const rows = await tx`select id from inquiries where id = ${WRITE_PROOF_ID}`;
    return rows.length;
  });
  if (bRead !== 0) breach("org B can read the row org A just wrote.");

  const bUpdate = await withOrg(sql, ORG_B, async (tx) => {
    const result = await tx`update inquiries set status = 'closed' where id = ${WRITE_PROOF_ID}`;
    return result.count;
  });
  if (bUpdate !== 0) breach("org B can update the row org A just wrote.");

  const bDelete = await withOrg(sql, ORG_B, async (tx) => {
    const result = await tx`delete from inquiries where id = ${WRITE_PROOF_ID}`;
    return result.count;
  });
  if (bDelete !== 0) breach("org B can delete the row org A just wrote.");

  const aRead = await withOrg(sql, ORG_A, async (tx) => {
    const rows = await tx`select id from inquiries where id = ${WRITE_PROOF_ID}`;
    return rows.length;
  });
  if (aRead !== 1) fail("org A cannot read the row it just wrote.");

  let crossOrgInsertRejected = false;
  try {
    await withOrg(sql, ORG_A, async (tx) => {
      await tx`
        insert into agent_runs (
          id, organization_id, role, trigger, output, approval_risk, owner_action
        ) values (
          ${`${ORG_A}-foreign-write`}, ${ORG_B}, 'qualifier', 'cross-tenant-probe',
          'Synthetic cross-tenant insert probe.', 'low', 'None.'
        )
      `;
    });
  } catch (error) {
    crossOrgInsertRejected = true;
    if (error.code !== "42501") {
      fail(`cross-tenant insert failed for the wrong reason: ${error.code ?? error.message}`);
    }
  }
  if (!crossOrgInsertRejected) breach("org A can write a row whose organization_id is org B.");
}

/** Export is a tenant read: it runs inside A's transaction and cannot see B. */
export async function exportTenantData(sql, orgId) {
  const data = {};
  await withOrg(sql, orgId, async (tx) => {
    for (const table of TENANT_TABLES) {
      data[table] = await tx.unsafe(`select * from ${ident(table)}`);
    }
  });
  return data;
}

export function assertExportOnlyOrg(data, orgId) {
  const other = orgId === ORG_A ? ORG_B : ORG_A;
  const ownPropertyIds = new Set((data.properties ?? []).map((row) => row.id));

  for (const table of TENANT_TABLES) {
    const rows = data[table] ?? [];
    for (const row of rows) {
      if (table === "organizations") {
        if (row.id !== orgId) breach(`export for ${orgId} contains organization ${row.id}.`);
      } else if (PROPERTY_CHILD_TABLES.includes(table)) {
        if (!ownPropertyIds.has(row.property_id)) {
          breach(`export for ${orgId} contains ${table} row for property ${row.property_id}.`);
        }
      } else if (row.organization_id !== orgId) {
        breach(`export for ${orgId} contains ${table} row for ${row.organization_id}.`);
      }
    }
    if (JSON.stringify(rows).includes(other)) {
      breach(`export for ${orgId} contains the marker ${other} in ${table}.`);
    }
  }

  const expected = Object.fromEntries(TENANT_TABLES.map((table) => [table, 1]));
  expected.inquiries = orgId === ORG_A ? 2 : 1;
  for (const table of TENANT_TABLES) {
    const actual = (data[table] ?? []).length;
    if (actual !== expected[table]) {
      fail(`export for ${orgId} has ${actual} ${table} rows; expected ${expected[table]}.`);
    }
  }

  const fxA = fixtureFor(orgId);
  for (const table of PROOF_TABLES) {
    const id = expectedIdFor(table, fxA);
    if (!(data[table] ?? []).some((row) => row.id === id)) {
      fail(`export for ${orgId} is missing ${table} row ${id}.`);
    }
  }
}

export async function writeExportFile(filePath, data) {
  const lines = [];
  for (const table of TENANT_TABLES) {
    for (const row of data[table] ?? []) {
      lines.push(JSON.stringify({ table, row }));
    }
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
}

export async function assertExportFile(filePath, orgId) {
  const text = await readFile(filePath, "utf8");
  const other = orgId === ORG_A ? ORG_B : ORG_A;
  if (text.includes(other)) breach(`export file ${filePath} contains ${other}.`);
  const parsed = text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (parsed.length === 0) fail(`export file ${filePath} is empty.`);
}

async function snapshotCounts(adminSql) {
  const counts = {};
  for (const table of TENANT_TABLES) {
    const rows = await adminSql.unsafe(`select count(*)::int as count from ${ident(table)}`);
    counts[table] = rows[0]?.count ?? 0;
  }
  return counts;
}

async function orphanRows(adminSql) {
  return adminSql.unsafe(`
    select 'organization_members.organization_id' as relation, count(*)::int as orphans
      from organization_members c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'properties.organization_id', count(*)::int
      from properties c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'units.property_id', count(*)::int
      from units c left join properties p on p.id = c.property_id where p.id is null
    union all
    select 'knowledge_articles.property_id', count(*)::int
      from knowledge_articles c left join properties p on p.id = c.property_id where p.id is null
    union all
    select 'listing_drafts.property_id', count(*)::int
      from listing_drafts c left join properties p on p.id = c.property_id where p.id is null
    union all
    select 'inquiries.organization_id', count(*)::int
      from inquiries c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'inquiries.property_id', count(*)::int
      from inquiries c left join properties p on p.id = c.property_id where p.id is null
    union all
    select 'support_tickets.organization_id', count(*)::int
      from support_tickets c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'support_tickets.property_id', count(*)::int
      from support_tickets c left join properties p on p.id = c.property_id where p.id is null
    union all
    select 'notification_deliveries.organization_id', count(*)::int
      from notification_deliveries c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'notification_events.organization_id', count(*)::int
      from notification_events c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'notification_events.notification_id', count(*)::int
      from notification_events c left join notification_deliveries p on p.id = c.notification_id where p.id is null
    union all
    select 'weekly_owner_reviews.organization_id', count(*)::int
      from weekly_owner_reviews c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'weekly_metric_observations.organization_id', count(*)::int
      from weekly_metric_observations c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'weekly_metric_observations.weekly_review_id', count(*)::int
      from weekly_metric_observations c left join weekly_owner_reviews p on p.id = c.weekly_review_id where p.id is null
    union all
    select 'approvals.organization_id', count(*)::int
      from approvals c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'agent_runs.organization_id', count(*)::int
      from agent_runs c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'agent_missions.organization_id', count(*)::int
      from agent_missions c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'resource_versions.organization_id', count(*)::int
      from resource_versions c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'transition_proposals.organization_id', count(*)::int
      from transition_proposals c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'approval_receipts.organization_id', count(*)::int
      from approval_receipts c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'approval_receipts.proposal_id', count(*)::int
      from approval_receipts c left join transition_proposals p on p.id = c.proposal_id where p.id is null
    union all
    select 'controlled_transitions.organization_id', count(*)::int
      from controlled_transitions c left join organizations p on p.id = c.organization_id where p.id is null
    union all
    select 'controlled_transitions.proposal_id', count(*)::int
      from controlled_transitions c left join transition_proposals p on p.id = c.proposal_id where p.id is null
    union all
    select 'controlled_transitions.approval_receipt_id', count(*)::int
      from controlled_transitions c left join approval_receipts p on p.id = c.approval_receipt_id where p.id is null
    union all
    select 'audit_events.organization_id', count(*)::int
      from audit_events c left join organizations p on p.id = c.organization_id where p.id is null
  `);
}

/**
 * Assertions 4 and 5: delete org A, prove every tenant row is gone with zero
 * orphans, and prove org B is byte-for-byte unchanged.
 */
async function countsForOrg(adminSql, fixture) {
  const counts = {};
  for (const table of TENANT_TABLES) {
    let rows;
    if (table === "organizations") {
      rows = await adminSql.unsafe(`select count(*)::int as count from ${ident(table)} where id = $1`, [
        fixture.orgId
      ]);
    } else if (PROPERTY_CHILD_TABLES.includes(table)) {
      rows = await adminSql.unsafe(
        `select count(*)::int as count from ${ident(table)} where property_id = $1`,
        [fixture.ids.property]
      );
    } else {
      rows = await adminSql.unsafe(
        `select count(*)::int as count from ${ident(table)} where organization_id = $1`,
        [fixture.orgId]
      );
    }
    counts[table] = rows[0]?.count ?? 0;
  }
  return counts;
}

// Reference tenant-deletion order. Child rows are removed before parents so the
// path does not depend on cascade ordering, and a new table without a delete
// step leaves the organization delete failing instead of silently orphaning.
const DELETE_ORDER = [
  "controlled_transitions",
  "approval_receipts",
  "transition_proposals",
  "resource_versions",
  "agent_missions",
  "agent_runs",
  "approvals",
  "weekly_metric_observations",
  "weekly_owner_reviews",
  "notification_events",
  "notification_deliveries",
  "support_tickets",
  "inquiries",
  "listing_drafts",
  "knowledge_articles",
  "units",
  "properties",
  "audit_events",
  "organization_members",
  "organizations"
];

export async function assertDeleteProof({ sql, adminSql, exportDir }) {
  const missingFromDelete = TENANT_TABLES.filter((table) => !DELETE_ORDER.includes(table));
  const extraInDelete = DELETE_ORDER.filter((table) => !TENANT_TABLES.includes(table));
  if (missingFromDelete.length || extraInDelete.length) {
    fail(
      `delete order does not match TENANT_TABLES: ` +
        `missing [${missingFromDelete.join(", ")}], extra [${extraInDelete.join(", ")}].`
    );
  }

  const beforeA = await countsForOrg(adminSql, fixtureFor(ORG_A));
  const beforeB = await countsForOrg(adminSql, fixtureFor(ORG_B));

  const fixtureA = fixtureFor(ORG_A);
  const deleted = await withOrg(sql, ORG_A, async (tx) => {
    const counts = {};
    for (const table of DELETE_ORDER) {
      const column =
        table === "organizations"
          ? "id"
          : PROPERTY_CHILD_TABLES.includes(table)
            ? "property_id"
            : "organization_id";
      const value = PROPERTY_CHILD_TABLES.includes(table) ? fixtureA.ids.property : ORG_A;
      const result = await tx.unsafe(
        `delete from ${ident(table)} where ${ident(column)} = $1`,
        [value]
      );
      counts[table] = result.count;
    }
    return counts;
  });

  for (const table of DELETE_ORDER) {
    if (deleted[table] !== beforeA[table]) {
      fail(
        `tenant delete removed ${deleted[table]} ${table} row(s) for org A; ` +
          `the fixture held ${beforeA[table]}.`
      );
    }
  }

  const after = await snapshotCounts(adminSql);
  const afterA = await countsForOrg(adminSql, fixtureFor(ORG_A));
  for (const table of TENANT_TABLES) {
    if (after[table] !== beforeB[table]) {
      fail(
        `delete left ${after[table] - beforeB[table]} extra ${table} row(s); ` +
          `expected only org B's ${beforeB[table]}.`
      );
    }
    if (afterA[table] !== 0) {
      fail(`delete left ${afterA[table]} ${table} row(s) for org A (seeded ${beforeA[table]}).`);
    }
  }

  const aOrganization = await adminSql`select id from organizations where id = ${ORG_A}`;
  if (aOrganization.length !== 0) fail("org A still exists after the tenant delete.");

  const aResource = await adminSql`select count(*)::int as count from resource_versions where organization_id = ${ORG_A}`;
  if ((aResource[0]?.count ?? 0) !== 0) fail("org A resource_versions survived the delete.");

  const writeProof = await adminSql`select id from inquiries where id = ${WRITE_PROOF_ID}`;
  if (writeProof.length !== 0) fail("the write-isolation row survived the tenant delete.");

  const orphans = (await orphanRows(adminSql)).filter((row) => row.orphans !== 0);
  if (orphans.length) {
    fail(`delete left orphans: ${orphans.map((row) => `${row.relation}=${row.orphans}`).join(", ")}`);
  }

  if (after.organizations !== 1) fail(`expected one surviving organization; found ${after.organizations}.`);

  const fxB = fixtureFor(ORG_B);
  for (const table of PROOF_TABLES) {
    const expected = expectedIdFor(table, fxB);
    const rows = await idsAs(sql, ORG_B, table);
    if (!rows.includes(expected)) fail(`org B lost its ${table} row after org A was deleted.`);
  }

  const bData = await exportTenantData(sql, ORG_B);
  assertExportOnlyOrg(bData, ORG_B);
  const bExportPath = path.join(exportDir, "org-b-after-delete.jsonl");
  await writeExportFile(bExportPath, bData);
  await assertExportFile(bExportPath, ORG_B);
}

/** Drop or restore FORCE RLS. Used only by the mutation check. */
export async function setForceRls(adminSql, tables, enabled) {
  for (const table of tables) {
    await adminSql
      .unsafe(`alter table ${ident(table)} ${enabled ? "force" : "no force"} row level security`)
      .simple();
  }
}

export async function runIsolationProof({
  databaseUrl,
  adminUrl,
  appUrl,
  exportDir = path.resolve("artifacts/isolation")
}) {
  const reset = process.env.ISOLATION_RESET === "1";
  const adminSql = connectAdmin(adminUrl);
  const sql = connect(databaseUrl);
  let appSql;

  try {
    await ensureIsolationDatabase({ adminSql, reset });
    console.log("schema: roles, schema and FORCE RLS are present; tenant tables are empty");

    await seedFixtures(sql);
    console.log("fixtures: two synthetic organizations seeded across all tenant tables");

    await assertOwnerRuntime(sql);
    console.log("role: proof runs as a NOSUPERUSER NOBYPASSRLS schema owner");

    await assertReadIsolation(sql);
    console.log("read isolation: zero org B rows visible to org A across six tables");

    await assertNoContextFailsClosed(sql);
    console.log("fail-closed: no tenant context returns zero rows on every pooled connection");

    await assertPooledContextIsolation(sql);
    console.log("pooling: 16 interleaved transactions kept their own tenant context");

    if (appUrl) {
      appSql = connect(appUrl);
      await assertReadIsolation(appSql);
      console.log("runtime role: the non-owner app role also sees zero org B rows");
    }

    await assertWriteIsolation(sql);
    console.log("write isolation: org B cannot read, update or delete org A's new row");

    await rm(exportDir, { recursive: true, force: true });
    const dataA = await exportTenantData(sql, ORG_A);
    assertExportOnlyOrg(dataA, ORG_A);
    const pathA = path.join(exportDir, "org-a-export.jsonl");
    await writeExportFile(pathA, dataA);
    await assertExportFile(pathA, ORG_A);
    console.log(`export: ${pathA} contains only org A rows`);

    const dataB = await exportTenantData(sql, ORG_B);
    assertExportOnlyOrg(dataB, ORG_B);
    const pathB = path.join(exportDir, "org-b-export.jsonl");
    await writeExportFile(pathB, dataB);
    await assertExportFile(pathB, ORG_B);
    console.log(`export: ${pathB} contains only org B rows`);

    await assertDeleteProof({ sql, adminSql, exportDir });
    console.log("delete: org A and every child row are gone, zero orphans, org B untouched");

    console.log("PASS: tenant isolation is proven at runtime.");
    return { exportDir };
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
    if (appSql) await appSql.end({ timeout: 5 }).catch(() => {});
    await adminSql.end({ timeout: 5 }).catch(() => {});
  }
}
