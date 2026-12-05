#!/usr/bin/env node
// Mutation check: prove the isolation proof fails when FORCE RLS is removed.
//
// A green isolation test is not evidence that it can catch a regression. This
// script resets the throwaway database, seeds the same fixtures, proves the
// baseline is green, removes FORCE ROW LEVEL SECURITY from every tenant table,
// and requires the same test to fail with an "Isolation breach". It restores
// the force flag in a finally block whether or not the breach was observed.

import {
  assertOwnerRuntime,
  assertReadIsolation,
  connect,
  connectAdmin,
  ensureIsolationDatabase,
  seedFixtures,
  setForceRls
} from "./lib/isolation-harness.mjs";
import { TENANT_TABLES } from "./lib/isolation-fixtures.mjs";

const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;

if (!databaseUrl || !adminUrl) {
  console.error("DATABASE_URL and ADMIN_DATABASE_URL are required for the mutation check.");
  process.exit(1);
}

const adminSql = connectAdmin(adminUrl);
const sql = connect(databaseUrl);

try {
  await ensureIsolationDatabase({ adminSql, reset: true });
  await seedFixtures(sql);
  await assertOwnerRuntime(sql);

  await assertReadIsolation(sql);
  console.log("baseline: isolation proof passes with FORCE RLS enabled");

  let observed;
  try {
    await setForceRls(adminSql, TENANT_TABLES, false);
    try {
      await assertReadIsolation(sql);
    } catch (error) {
      observed = error;
    }
  } finally {
    await setForceRls(adminSql, TENANT_TABLES, true);
  }

  if (!observed) {
    throw new Error(
      "MUTATION NOT DETECTED: the isolation proof still passed with FORCE RLS removed. " +
        "The proof cannot catch this regression."
    );
  }
  if (!String(observed.message).includes("Isolation breach")) {
    throw new Error(
      `MUTATION FAILED FOR THE WRONG REASON: ${observed.message}. ` +
        "Expected an Isolation breach from visible cross-tenant rows."
    );
  }

  console.log(`mutation: proof failed as required -> ${observed.message}`);

  await assertReadIsolation(sql);
  console.log("restore: FORCE RLS restored and the isolation proof passes again");
  console.log("PASS: the isolation proof catches a FORCE RLS regression.");
} catch (error) {
  console.error(`\nMUTATION CHECK FAILED\n${error.message}\n`);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 }).catch(() => {});
  await adminSql.end({ timeout: 5 }).catch(() => {});
}
