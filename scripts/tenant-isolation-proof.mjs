#!/usr/bin/env node
// Run the runtime tenant-isolation proof against a throwaway local Postgres.
//
//   ADMIN_DATABASE_URL=postgres://postgres:postgres@localhost:5432/property_portal_isolation \
//   DATABASE_URL=postgres://property_os_owner:isolation_owner_pw@localhost:5432/property_portal_isolation \
//   APP_DATABASE_URL=postgres://property_os_app:isolation_app_pw@localhost:5432/property_portal_isolation \
//   npm run test:isolation
//
// The second run against the same database needs ISOLATION_RESET=1.

import { runIsolationProof } from "./lib/isolation-harness.mjs";

const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const appUrl = process.env.APP_DATABASE_URL || undefined;

if (!databaseUrl || !adminUrl) {
  console.error(
    "DATABASE_URL (property_os_owner) and ADMIN_DATABASE_URL (throwaway Postgres admin) are required.\n" +
      "See docs/ISOLATION-PROOF.md for the exact command."
  );
  process.exit(1);
}

try {
  const result = await runIsolationProof({ databaseUrl, adminUrl, appUrl });
  console.log(`Isolation export: ${result.exportDir}`);
} catch (error) {
  console.error(`\nISOLATION PROOF FAILED\n${error.message}\n`);
  process.exitCode = 1;
}
