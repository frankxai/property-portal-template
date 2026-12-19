// Synthetic tenant fixtures for the isolation proof.
//
// Every identifier below contains the organization id, so a leaked row is
// visible in an export diff without reading the table. No value is copied from
// a real client, and every person-shaped field is obviously fake.

export const ORG_A = "org-a";
export const ORG_B = "org-b";

// The six tables the isolation proof asserts row by row. They map to the
// products the agency actually sells: properties, listing drafts (the schema
// has no `listings` table), inquiries, support tickets, agent runs and the
// notification outbox.
export const PROOF_TABLES = [
  "properties",
  "listing_drafts",
  "inquiries",
  "support_tickets",
  "agent_runs",
  "notification_deliveries"
];

// Every table that db/rls.sql protects. Delete and export cover all of them so
// a child row cannot survive an offboarding unnoticed.
export const TENANT_TABLES = [
  "organizations",
  "organization_members",
  "properties",
  "units",
  "knowledge_articles",
  "listing_drafts",
  "inquiries",
  "support_tickets",
  "notification_deliveries",
  "notification_events",
  "weekly_owner_reviews",
  "weekly_metric_observations",
  "approvals",
  "agent_runs",
  "agent_missions",
  "resource_versions",
  "transition_proposals",
  "approval_receipts",
  "controlled_transitions",
  "audit_events"
];

// These tables have no organization_id column. db/rls.sql isolates them through
// property_os_property_in_current_org(property_id); the proof asserts that
// transitive boundary explicitly.
export const PROPERTY_CHILD_TABLES = ["units", "knowledge_articles", "listing_drafts"];

export const ORG_COLUMN = {
  organizations: "id"
};

export function orgColumn(table) {
  return ORG_COLUMN[table] ?? "organization_id";
}

export function fixtureFor(orgId) {
  if (orgId !== ORG_A && orgId !== ORG_B) {
    throw new Error(`Unknown synthetic organization: ${orgId}`);
  }
  const letter = orgId === ORG_A ? "a" : "b";
  const id = (suffix) => `${orgId}-${suffix}`;
  const slug = `synthetic-${letter}-property`;
  const property = id("property");

  return {
    orgId,
    letter,
    slug,
    email: `owner-${letter}@example.test`,
    renterEmail: `renter-${letter}@example.test`,
    payloadHash: letter.repeat(64),
    ids: {
      member: id("member"),
      property,
      unit: id("unit"),
      knowledge: id("knowledge"),
      listingDraft: id("listing-draft"),
      inquiry: id("inquiry"),
      supportTicket: id("support-ticket"),
      notification: id("notification"),
      notificationEvent: id("notification-event"),
      weeklyReview: id("weekly-review"),
      weeklyMetric: id("weekly-metric"),
      approval: id("approval"),
      agentRun: id("agent-run"),
      agentMission: id("agent-mission"),
      transitionProposal: id("transition-proposal"),
      approvalReceipt: id("approval-receipt"),
      controlledTransition: id("controlled-transition"),
      auditEvent: id("audit-event")
    }
  };
}

export const WRITE_PROOF_ID = `${ORG_A}-write-proof`;

export function expectedIdFor(table, fixture) {
  const ids = fixture.ids;
  const map = {
    properties: ids.property,
    listing_drafts: ids.listingDraft,
    inquiries: ids.inquiry,
    support_tickets: ids.supportTicket,
    agent_runs: ids.agentRun,
    notification_deliveries: ids.notification
  };
  const value = map[table];
  if (!value) throw new Error(`No proof id is defined for table ${table}`);
  return value;
}

/**
 * Insert one complete synthetic tenant. Returns the fixture.
 *
 * The insert runs inside one transaction with property_os.organization_id set,
 * because FORCE ROW LEVEL SECURITY applies to the schema owner too. A fixture
 * that cannot be written under its own tenant context is a broken fixture, not
 * a reason to relax the policy.
 */
export async function seedOrganization(sql, fixture) {
  const { orgId, ids, slug } = fixture;
  const observedAt = "2026-12-05T00:00:00.000Z";
  const expiresAt = "2027-01-05T00:00:00.000Z";

  await sql.begin(async (tx) => {
    await tx`select set_config('property_os.organization_id', ${orgId}, true)`;

    await tx`
      insert into organizations (id, name, plan, country)
      values (${orgId}, ${`Synthetic Property Studio ${fixture.letter.toUpperCase()}`}, 'pilot', 'Germany')
    `;

    await tx`
      insert into organization_members (
        id, organization_id, email, role, identity_issuer, identity_subject, status, last_authenticated_at
      ) values (
        ${ids.member}, ${orgId}, ${fixture.email}, 'owner',
        'https://issuer.example.test', ${`subject-${fixture.letter}`}, 'active', ${observedAt}
      )
    `;

    await tx`
      insert into properties (
        id, organization_id, slug, name, status, public_area, city, country,
        approved_public_facts, private_owner_notes
      ) values (
        ${ids.property}, ${orgId}, ${slug}, ${`Synthetic Property ${fixture.letter.toUpperCase()}`},
        'approved', 'Synthetic district', 'Berlin', 'Germany',
        ${tx.json({ bedrooms: 2, note: "synthetic fixture", organization: orgId })},
        ${tx.json({ note: "synthetic fixture; no real owner data" })}
      )
    `;

    await tx`
      insert into units (
        id, property_id, name, status, bedrooms, max_occupancy, public_pricing, private_pricing
      ) values (
        ${ids.unit}, ${ids.property}, ${`Synthetic Unit ${fixture.letter.toUpperCase()}`},
        'available', 2, 3,
        ${tx.json({ display: "synthetic price withheld" })},
        ${tx.json({ note: "synthetic fixture" })}
      )
    `;

    await tx`
      insert into knowledge_articles (
        id, property_id, audience, title, body, status, contains_private_data
      ) values (
        ${ids.knowledge}, ${ids.property}, 'public', ${`Synthetic guide ${fixture.letter.toUpperCase()}`},
        'Synthetic fixture body. No real property facts.', 'published', false
      )
    `;

    await tx`
      insert into listing_drafts (
        id, property_id, channel, status, headline, body, missing_facts, owner_checklist, publication_mode
      ) values (
        ${ids.listingDraft}, ${ids.property}, 'example-portal', 'draft',
        ${`Synthetic listing ${fixture.letter.toUpperCase()}`},
        'Synthetic listing body. No real property facts.',
        ${tx.json([])}, ${tx.json([])}, 'manual-copy'
      )
    `;

    await tx`
      insert into inquiries (
        id, organization_id, property_id, source, status, requester_name, requester_email,
        rental_window, message_private, sanitized_summary, owner_approval_required
      ) values (
        ${ids.inquiry}, ${orgId}, ${ids.property}, 'own-website', 'owner-review',
        ${`Synthetic Renter ${fixture.letter.toUpperCase()}`}, ${fixture.renterEmail},
        '2027-01-01 to 2027-02-01', 'Synthetic inquiry. No real person wrote this.',
        ${`Synthetic inquiry for ${orgId}.`}, true
      )
    `;

    await tx`
      insert into support_tickets (
        id, organization_id, property_id, category, urgency, route, status,
        message_private, sanitized_summary, owner_action, owner_approval_required
      ) values (
        ${ids.supportTicket}, ${orgId}, ${ids.property}, 'maintenance', 'standard',
        'owner-review', 'new', 'Synthetic support message. No real person wrote this.',
        ${`Synthetic support ticket for ${orgId}.`}, 'Review the synthetic ticket.', true
      )
    `;

    await tx`
      insert into notification_deliveries (
        id, organization_id, source_id, kind, urgency, route, sanitized_summary, owner_action,
        payload_hash, status, primary_target, fallback_target, primary_attempt_count, fallback_attempt_count
      ) values (
        ${ids.notification}, ${orgId}, ${ids.inquiry}, 'inquiry', 'standard', 'owner-review',
        ${`Synthetic notification for ${orgId}.`}, 'Review the synthetic inquiry.',
        ${fixture.payloadHash}, 'queued', 'none', 'none', 0, 0
      )
    `;

    await tx`
      insert into notification_events (
        id, organization_id, notification_id, event_type, provider, payload_hash, metadata, occurred_at
      ) values (
        ${ids.notificationEvent}, ${orgId}, ${ids.notification}, 'queued', 'none',
        ${fixture.payloadHash}, ${tx.json({ synthetic: true })}, ${observedAt}
      )
    `;

    await tx`
      insert into weekly_owner_reviews (
        id, organization_id, week_of, status, started_at
      ) values (
        ${ids.weeklyReview}, ${orgId}, '2026-12-01', 'in-progress', ${observedAt}
      )
    `;

    await tx`
      insert into weekly_metric_observations (
        id, organization_id, weekly_review_id, metric_id, label, value_numeric, unit,
        target, status, source, evidence_ref, observed_at
      ) values (
        ${ids.weeklyMetric}, ${orgId}, ${ids.weeklyReview}, 'owner-review-time',
        'Owner review time', 12, 'minutes', '<= 15', 'met', 'server-derived',
        ${`synthetic:${orgId}`}, ${observedAt}
      )
    `;

    await tx`
      insert into approvals (
        id, organization_id, subject_type, subject_id, status, requested_by
      ) values (
        ${ids.approval}, ${orgId}, 'inquiry', ${ids.inquiry}, 'requested', 'system'
      )
    `;

    await tx`
      insert into agent_runs (
        id, organization_id, role, trigger, output, approval_risk, owner_action, source_refs
      ) values (
        ${ids.agentRun}, ${orgId}, 'qualifier', 'synthetic-fixture',
        'Synthetic agent output. No real lead data.', 'low', 'Review the synthetic output.',
        ${tx.json([])}
      )
    `;

    await tx`
      insert into agent_missions (
        id, organization_id, role, property_slug, objective, success_metric,
        status, authority, stages, owner_action
      ) values (
        ${ids.agentMission}, ${orgId}, 'qualifier', ${slug},
        'Synthetic mission objective.', 'Synthetic success metric.', 'planned', 'draft-only',
        ${tx.json([{ name: "ground", status: "pending" }])}, 'Review the synthetic mission.'
      )
    `;

    await tx`
      insert into resource_versions (organization_id, resource_id, version_hash, updated_at)
      values (${orgId}, ${ids.property}, ${`version-${fixture.letter}-v1`}, ${observedAt})
    `;

    await tx`
      insert into transition_proposals (
        id, organization_id, operation, resource_id, base_version_hash, payload_hash,
        summary, status, created_by
      ) values (
        ${ids.transitionProposal}, ${orgId}, 'update', ${ids.property},
        ${`version-${fixture.letter}-v1`}, ${`payload-${fixture.letter}`},
        'Synthetic transition proposal.', 'pending', 'synthetic-agent'
      )
    `;

    await tx`
      insert into approval_receipts (
        id, proposal_id, organization_id, actor_id, actor_role, operation, resource_id,
        base_version_hash, payload_hash, policy_version, scopes, status, issued_at, expires_at
      ) values (
        ${ids.approvalReceipt}, ${ids.transitionProposal}, ${orgId}, ${ids.member}, 'owner',
        'update', ${ids.property}, ${`version-${fixture.letter}-v1`}, ${`payload-${fixture.letter}`},
        'policy-v1', ${tx.json([])}, 'active', ${observedAt}, ${expiresAt}
      )
    `;

    await tx`
      insert into controlled_transitions (
        id, organization_id, proposal_id, approval_receipt_id, idempotency_key, operation,
        resource_id, previous_version_hash, new_version_hash, undo_metadata, applied_by
      ) values (
        ${ids.controlledTransition}, ${orgId}, ${ids.transitionProposal}, ${ids.approvalReceipt},
        ${`idempotency-${fixture.letter}`}, 'update', ${ids.property},
        ${`version-${fixture.letter}-v1`}, ${`version-${fixture.letter}-v2`},
        ${tx.json({})}, ${ids.member}
      )
    `;

    await tx`
      insert into audit_events (
        id, organization_id, actor, event_type, subject_type, subject_id, metadata
      ) values (
        ${ids.auditEvent}, ${orgId}, 'owner', 'fixture.seeded', 'organization', ${orgId},
        ${tx.json({ synthetic: true })}
      )
    `;
  });

  return fixture;
}

export async function seedFixtures(sql) {
  const fixtures = [fixtureFor(ORG_A), fixtureFor(ORG_B)];
  for (const fixture of fixtures) {
    await seedOrganization(sql, fixture);
  }
  return fixtures;
}
