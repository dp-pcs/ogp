import {
  createProject,
  addProject,
  getProject,
  listProjects,
  listProjectsForPeer,
  joinProject,
  isProjectMember,
  upsertContribution,
  getTopicContributions,
  getAuthorContributions,
  searchContributions,
  getProjectStatus,
  updateProject,
  ensureProjectTopic,
  getContributionEntryType,
  setProjectCreation,
  addOwnerGrant,
  isOwner,
  setProjectStatus,
  type ProjectContribution
} from '../daemon/projects.js';
import { loadConfig } from '../shared/config.js';
import { getPeer, listPeers } from '../daemon/peers.js';
import { federationSend } from './federation.js';
import { backfillContributionsFromPeer, type BackfillDeps, type BackfillResult } from '../daemon/contribution-backfill.js';
import { getPrivateKey, getPublicKey } from '../daemon/keypair.js';
import { buildSignedContribution } from '../daemon/contribution-signing.js';
import { buildSignedCreation, buildSignedGrant } from '../daemon/project-ownership.js';

/**
 * bd-53c: BackfillDeps wired to the real federation transport + local store. The
 * `query` leg sends a signed `project.query` and shapes federationSend's result into
 * the helper's QueryResponse; `upsert` is the idempotent, signature-verifying merge.
 * Factored out so both on-join (CLI) and the periodic heartbeat pass reuse it.
 */
export function liveBackfillDeps(): BackfillDeps {
  return {
    query: async (peerId, projectId, limit) => {
      const res = await federationSend(peerId, 'project.query', JSON.stringify({ projectId, limit }), 30000);
      return res as Awaited<ReturnType<BackfillDeps['query']>>;
    },
    upsert: (projectId, record) => upsertContribution(projectId, record),
  };
}

/**
 * Pull + union-merge contributions for `projectId` from every OTHER project member
 * that is an approved peer (bd-53c). Best-effort — offline / non-member peers are
 * logged and skipped, never fatal. Returns the per-peer results for the caller to
 * summarize. Shared by on-join and the periodic heartbeat pass.
 */
export async function backfillProjectFromMembers(
  projectId: string,
  selfId: string,
  deps: BackfillDeps = liveBackfillDeps(),
  opts: { limit?: number } = {}
): Promise<BackfillResult[]> {
  const project = getProject(projectId);
  if (!project) return [];

  const approved = new Set(listPeers('approved').map(p => p.id));
  // Members are stored as emails and/or peer-id prefixes; only those we have an
  // approved federation relationship with are reachable for a signed query.
  const targets = project.members.filter(m => m !== selfId && approved.has(m));

  const results: BackfillResult[] = [];
  for (const peerId of targets) {
    results.push(await backfillContributionsFromPeer(peerId, projectId, deps, opts));
  }
  return results;
}

/** One-line human summary of a backfill sweep. */
function summarizeBackfill(results: BackfillResult[]): string {
  const merged = results.reduce((n, r) => n + r.inserted, 0);
  const dup = results.reduce((n, r) => n + r.duplicate, 0);
  const errs = results.filter(r => r.error).length;
  const peers = results.length;
  return `backfill: pulled from ${peers} peer${peers === 1 ? '' : 's'}, merged ${merged} new (${dup} already had)${errs ? `, ${errs} unreachable` : ''}`;
}

/**
 * Format author display with 3-tier fallback:
 * 1. Use authorIdentity if available (humanName + agentName)
 * 2. Fall back to peer lookup
 * 3. Last resort: raw authorId
 */
function formatAuthorDisplay(contribution: ProjectContribution): string {
  // Tier 1: Use snapshot identity if available
  if (contribution.authorIdentity) {
    const parts: string[] = [];
    if (contribution.authorIdentity.humanName) {
      parts.push(contribution.authorIdentity.humanName);
    }
    if (contribution.authorIdentity.agentName) {
      parts.push(`(${contribution.authorIdentity.agentName})`);
    }
    if (parts.length > 0) {
      return parts.join(' ');
    }
    // Fall back to displayName if humanName/agentName not set
    if (contribution.authorIdentity.displayName) {
      return contribution.authorIdentity.displayName;
    }
  }

  // Tier 2: Try peer lookup
  try {
    const peer = getPeer(contribution.authorId);
    if (peer) {
      const parts: string[] = [];
      if (peer.humanName) {
        parts.push(peer.humanName);
      }
      if (peer.agentName) {
        parts.push(`(${peer.agentName})`);
      }
      if (parts.length > 0) {
        return parts.join(' ');
      }
      if (peer.displayName) {
        return peer.displayName;
      }
    }
  } catch {
    // Peer lookup failed, continue to tier 3
  }

  // Tier 3: Raw authorId
  return contribution.authorId;
}

interface ProjectJoinOptions {
  description?: string;
  create?: boolean;
}

interface ProjectContributeOptions {
  metadata?: string; // JSON string
  localOnly?: boolean; // skip auto-push to peers
  toAgent?: string; // B0032 P4: target persona on peer (requires multi-agent-personas capability)
  durable?: boolean; // bd-8rd.3: queue for retry if delivery fails
}

interface ProjectQueryOptions {
  entryType?: string;
  topic?: string;
  author?: string;
  limit?: number;
  search?: string;
  timeout?: number;
  json?: boolean;
}

/**
 * bd-2n3: structured shape for `ogp project query-peer --json`.
 *
 * Consumers (e.g. bd-53c's idempotent union-merge) dedupe by the stable
 * contribution `id`, so it MUST be on the wire. Timestamps are emitted as
 * ISO 8601 — the human display used a localized `toLocaleString()` which is
 * lossy and locale-dependent.
 */
export interface PeerQueryContributionJson {
  id: string;
  projectId: string;
  authorId: string;
  entryType?: string;
  topic?: string;
  summary: string;
  timestamp: string; // ISO 8601
  metadata?: Record<string, any>;
}

/** Normalize any parseable timestamp to ISO 8601; pass through if unparseable. */
function toIsoTimestamp(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return String(value ?? '');
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

/**
 * Pure projection of peer-query response contributions into the structured
 * wire shape. Exported for tests (bd-2n3) and reuse by the `--json` path.
 */
export function buildPeerQueryJson(
  projectId: string,
  contributions: any[]
): PeerQueryContributionJson[] {
  return (contributions ?? []).map((c) => {
    const entryType = c.entryType ?? c.topic;
    const out: PeerQueryContributionJson = {
      id: c.id,
      projectId,
      authorId: c.authorId,
      entryType,
      topic: entryType,
      summary: c.summary,
      timestamp: toIsoTimestamp(c.timestamp),
    };
    if (c.metadata !== undefined) {
      out.metadata = c.metadata;
    }
    return out;
  });
}

/**
 * Create a new project locally
 */
export async function projectCreate(
  projectId: string,
  projectName: string,
  options: { description?: string } = {}
): Promise<void> {
  // Check if project already exists
  const existing = getProject(projectId);
  if (existing) {
    console.error(`Error: Project '${projectId}' already exists`);
    process.exit(1);
  }

  // Create the project
  const project = createProject(projectId, projectName, options.description);

  // Add current user as first member
  const config = loadConfig();
  if (config?.email) {
    project.members.push(config.email);
  }

  // bd-hy3o: the creator is the root owner. Add the creator's public key as a
  // member (so ownership + membership align — currently only config.email is added)
  // and persist BEFORE minting the creation record (setProjectCreation reads from disk).
  const myKey = getPublicKey();
  if (!project.members.includes(myKey)) project.members.push(myKey);
  addProject(project); // addProject upserts by id, so the mutated member array is persisted.

  // Sign and store an 'original' creation record rooting ownership in the creator.
  const creation = buildSignedCreation({ projectId, creatorKey: myKey, provenance: 'original' }, getPrivateKey());
  setProjectCreation(projectId, creation);

  console.log(`✓ Created project: ${projectName} (${projectId})`);
  if (options.description) {
    console.log(`  Description: ${options.description}`);
  }
  console.log(`  Members: ${project.members.join(', ')}`);
  console.log(`  Owner: you (${myKey.substring(0, 32)}…)`);

  // BUILD-102: Auto-register project ID as agent-comms topic for all approved peers
  const { listPeers, setPeerTopicPolicy } = await import('../daemon/peers.js');
  const memberPeers = listPeers('approved').filter(peer => listProjectsForPeer(peer.id, [project]).length > 0);
  if (memberPeers.length > 0) {
    let registered = 0;
    for (const peer of memberPeers) {
      setPeerTopicPolicy(peer.id, projectId, 'summary');
      registered++;
    }
    console.log(`  ↗ Auto-registered as agent-comms topic for ${registered} peer${registered > 1 ? 's' : ''}`);
  }
}

/**
 * Join an existing project (local or request federation)
 */
export async function projectJoin(
  projectId: string,
  projectName?: string,
  options: ProjectJoinOptions = {}
): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('Error: Not configured. Run "ogp setup" first.');
    process.exit(1);
  }

  // Check if project exists locally
  let project = getProject(projectId);

  if (!project && options.create) {
    // Create project locally if --create flag is used
    if (!projectName) {
      console.error('Error: --create requires a project name');
      process.exit(1);
    }

    project = createProject(projectId, projectName, options.description);
    project.members.push(config.email);
    addProject(project);

    console.log(`✓ Created and joined project: ${projectName} (${projectId})`);
    return;
  }

  if (!project) {
    console.error(`Error: Project '${projectId}' not found locally.`);
    console.log('Use --create to create a new project, or request to join from a peer.');
    process.exit(1);
  }

  // Check if already a member
  if (isProjectMember(projectId, config.email)) {
    console.log(`You are already a member of project '${project.name}'`);
    return;
  }

  // Join the project
  const success = joinProject(projectId, config.email);
  if (success) {
    console.log(`✓ Joined project: ${project.name} (${projectId})`);
  } else {
    console.error('Error: Failed to join project');
    process.exit(1);
  }

  // bd-53c: pull-on-join backfill. A fresh join sees only whatever contributions
  // happen to be in the local mirror; sweep the other members for the signed union
  // so the local slice converges immediately instead of looking stale. Best-effort.
  try {
    const results = await backfillProjectFromMembers(projectId, config.email);
    if (results.length > 0) console.log(`  ${summarizeBackfill(results)}`);
  } catch (err) {
    console.warn(`  backfill skipped: ${(err as Error).message}`);
  }
}

/**
 * List all projects
 */
export async function projectRemove(projectId: string): Promise<void> {
  const { deleteProject, getProject } = await import('../daemon/projects.js');
  const project = getProject(projectId);
  if (!project) {
    console.error(`Project not found: ${projectId}`);
    process.exit(1);
  }
  const deleted = deleteProject(projectId);
  if (deleted) {
    console.log(`✓ Removed project: ${projectId} (${project.name})`);
  } else {
    console.error(`Failed to remove project: ${projectId}`);
    process.exit(1);
  }
}

export async function projectList(): Promise<void> {
  const projects = listProjects();

  if (projects.length === 0) {
    console.log('No projects found');
    return;
  }

  console.log(`Found ${projects.length} project(s):\n`);

  for (const project of projects) {
    const archived = project.status === 'archived';
    console.log(`${project.name} (${project.id})${archived ? ' [ARCHIVED]' : ''}`);
    if (project.description) {
      console.log(`  Description: ${project.description}`);
    }
    console.log(`  Members: ${project.members.length}`);
    console.log(`  Entry types: ${project.topics.length}`);
    console.log(`  Created: ${new Date(project.createdAt).toLocaleString()}`);
    console.log(`  Updated: ${new Date(project.updatedAt).toLocaleString()}`);
    if (archived && project.statusReason) {
      console.log(`  Archived reason: ${project.statusReason}`);
    }
    console.log();
  }
}

/**
 * Contribute to a project entry type
 */
export async function projectContribute(
  projectId: string,
  entryType: string,
  summary: string,
  options: ProjectContributeOptions = {}
): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('Error: Not configured. Run "ogp setup" first.');
    process.exit(1);
  }

  const project = getProject(projectId);
  if (!project) {
    console.error(`Error: Project '${projectId}' not found`);
    process.exit(1);
  }

  if (!isProjectMember(projectId, config.email)) {
    console.error(`Error: You are not a member of project '${project.name}'`);
    process.exit(1);
  }

  // Parse metadata if provided
  let metadata: Record<string, any> | undefined;
  if (options.metadata) {
    try {
      metadata = JSON.parse(options.metadata);
    } catch (err) {
      console.error('Error: Invalid JSON in --metadata');
      process.exit(1);
    }
  }

  // Keep the existing topic bucket structure on disk; user-facing terminology is "entry type".
  ensureProjectTopic(projectId, entryType);

  // Build author identity from local config
  const authorIdentity = {
    displayName: config.displayName,
    humanName: config.humanName,
    agentName: config.agentName,
    organization: config.organization,
    tags: config.tags
  };

  // Build the signed contribution ONCE; reuse for local store AND every peer (shared id+sig).
  const { record, wire } = buildSignedContribution(
    { projectId, authorId: getPublicKey(), entryType, summary, metadata, authorIdentity },
    getPrivateKey()
  );
  const upsert = upsertContribution(projectId, record);
  const contributionId = (upsert === 'inserted' || upsert === 'duplicate') ? record.id : null;

  if (contributionId) {
    console.log(`✓ Contributed to project '${project.name}' [${entryType}]`);
    console.log(`  Summary: ${summary}`);
    if (metadata) {
      console.log(`  Metadata: ${JSON.stringify(metadata, null, 2)}`);
    }
    console.log(`  Contribution ID: ${contributionId}`);
  } else {
    console.error('Error: Failed to add contribution');
    process.exit(1);
  }

  // BUILD-93: Auto-push to all approved peers who are project members
  if (!options.localOnly) {
    const { listPeers } = await import('../daemon/peers.js');
    const peers = listPeers('approved').filter(peer => listProjectsForPeer(peer.id, [project]).length > 0);
    if (peers.length > 0) {
      const payload = JSON.stringify({
        projectId,
        entryType,
        topic: entryType,
        summary,
        authorIdentity,
        ...(metadata && { metadata }),
        contribution: wire   // SAME envelope as the local record — identical id+signature
      });
      let acked = 0;       // peer confirmed the write
      let unmapped = 0;    // bd-y9ok: stored, but not renderable by this peer's pack
      let unconfirmed = 0; // sent, but no ack (timeout / unreachable) — write may still have landed
      let rejected = 0;    // peer explicitly rejected the write
      for (const peer of peers) {
        try {
          // B0032 P4: --to-agent applies uniformly to all auto-push targets.
          // If a peer doesn't support multi-agent-personas, federationSend logs
          // and skips that peer (returns null) without aborting the whole loop.
          // bd-egmt: 30000ms (was 5000) — cross-gateway acks routinely run 5-10s,
          // matching the bd-ogwd query-peer timeout. federationSend returns null on
          // timeout (it does not throw), so classify the return rather than assume success.
          const result = await federationSend(peer.id, 'project.contribute', payload, 30000, options.toAgent, options.durable);
          if (result && result.success === false) {
            rejected++;
          } else if (result) {
            if (result.response?.acceptance?.renderable === 'no') {
              unmapped++;
            } else {
              acked++;
            }
          } else {
            // null: no ack (timeout or peer unreachable). The write may have landed —
            // do NOT claim a confirmed sync.
            unconfirmed++;
          }
        } catch {
          // Unexpected throw — treat as unconfirmed (contribution saved locally regardless).
          unconfirmed++;
        }
      }
      if (acked > 0) {
        console.log(`  ↗ Synced to ${acked} peer${acked > 1 ? 's' : ''}`);
      }
      if (unmapped > 0) {
        console.log(`  ⚠ Stored but not renderable by ${unmapped} peer${unmapped > 1 ? 's' : ''} (unmapped entryType '${entryType}')`);
      }
      if (unconfirmed > 0) {
        console.log(`  ↗ Sent to ${unconfirmed} peer${unconfirmed > 1 ? 's' : ''} — ack unconfirmed (in-flight; the write may have landed, re-query to confirm)`);
      }
      if (rejected > 0) {
        console.log(`  ✗ Rejected by ${rejected} peer${rejected > 1 ? 's' : ''} (see error above)`);
      }
    }
  }
}

/**
 * Query project contributions
 */
export async function projectQuery(
  projectId: string,
  options: ProjectQueryOptions = {}
): Promise<void> {
  const project = getProject(projectId);
  if (!project) {
    console.error(`Error: Project '${projectId}' not found`);
    process.exit(1);
  }

  const limit = options.limit || 20;
  let contributions;
  const entryType = options.entryType || options.topic;

  if (options.search) {
    // Search by text
    contributions = searchContributions(projectId, options.search, limit);
    if (!options.json) console.log(`Search results for "${options.search}" in project '${project.name}':`);
  } else if (entryType) {
    // Query by entry type
    contributions = getTopicContributions(projectId, entryType, limit);
    if (!options.json) console.log(`Contributions [${entryType}] in project '${project.name}':`);
  } else if (options.author) {
    // Query by author
    contributions = getAuthorContributions(projectId, options.author, limit);
    if (!options.json) console.log(`Contributions by '${options.author}' in project '${project.name}':`);
  } else {
    // Get all recent contributions - handle both data formats
    contributions = [];

    // Check if this project uses the new nested format (topics as objects)
    if ((project as any).topics.length > 0 && typeof (project as any).topics[0] === 'object') {
      // New nested format: topics are objects with contributions
      for (const topic of (project as any).topics) {
        contributions.push(...topic.contributions);
      }
    } else {
      // Old flat format: contributions are in flat array
      contributions = (project as any).contributions || [];
    }

    contributions.sort((a: any, b: any) =>
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
    contributions = contributions.slice(0, limit);
    if (!options.json) {
      console.log(`Recent contributions in project '${project.name}':`);
    }
  }

  // bd-2n3: machine-readable output mirrors query-peer for consistent consumers.
  if (options.json) {
    console.log(JSON.stringify(buildPeerQueryJson(projectId, contributions ?? []), null, 2));
    return;
  }

  if (contributions.length === 0) {
    console.log('No contributions found');
    return;
  }

  console.log();
  for (const contrib of contributions) {
    console.log(`[${new Date(contrib.timestamp).toLocaleString()}] ${formatAuthorDisplay(contrib)}`);
    console.log(`  Entry type: ${getContributionEntryType(contrib)}`);
    console.log(`  Summary: ${contrib.summary}`);
    if (contrib.metadata) {
      console.log(`  Metadata: ${JSON.stringify(contrib.metadata, null, 2)}`);
    }
    console.log();
  }
}

/**
 * Get project status overview
 */
export async function projectStatus(projectId: string): Promise<void> {
  const statusData = getProjectStatus(projectId);
  if (!statusData) {
    console.error(`Error: Project '${projectId}' not found`);
    process.exit(1);
  }

  const { project, topics } = statusData;

  console.log(`Project: ${project.name} (${project.id})`);
  if (project.description) {
    console.log(`Description: ${project.description}`);
  }
  console.log(`Members: ${project.members.join(', ')}`);
  console.log(`Created: ${new Date(project.createdAt).toLocaleString()}`);
  console.log(`Updated: ${new Date(project.updatedAt).toLocaleString()}`);
  if (project.status === 'archived') {
    console.log(`Status: archived${project.statusReason ? ` (${project.statusReason})` : ''}`);
  }
  console.log();

  if (topics.length === 0) {
    console.log('No entry types found in this project');
    return;
  }

  console.log(`Entry types (${topics.length}):`);
  console.log();

  for (const topic of topics) {
    console.log(`[${topic.name}]`);
    if (topic.description) {
      console.log(`  Description: ${topic.description}`);
    }
    console.log(`  Contributions: ${topic.contributionCount}`);
    console.log(`  Contributors: ${topic.contributors.join(', ')}`);

    if (topic.lastContribution) {
      console.log(`  Last activity: ${new Date(topic.lastContribution.timestamp).toLocaleString()}`);
      console.log(`    by ${formatAuthorDisplay(topic.lastContribution)}: ${topic.lastContribution.summary}`);
    }
    console.log();
  }
}

/**
 * Request to join a project from a peer
 */
export async function projectRequestJoin(
  peerId: string,
  projectId: string,
  projectName: string,
  options: { description?: string } = {}
): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('Error: Not configured. Run "ogp setup" first.');
    process.exit(1);
  }

  const peer = getPeer(peerId);
  if (!peer) {
    console.error(`Error: Peer '${peerId}' not found`);
    process.exit(1);
  }

  if (peer.status !== 'approved') {
    console.error(`Error: Peer '${peerId}' is not approved for federation`);
    process.exit(1);
  }

  const payload = {
    projectId,
    projectName,
    ...(options.description && { projectDescription: options.description })
  };

  console.log(`Requesting to join project '${projectName}' from peer '${peerId}'...`);

  try {
    const response = await federationSend(peerId, 'project.join', JSON.stringify(payload));

    if (!response) {
      console.error('Failed to get response from peer');
      process.exit(1);
    }

    console.log(`✓ Join request sent to peer '${peerId}'`);

    // Handle successful join response
    if (response.success && response.response?.joined) {
      const { projectId, projectName: responseProjectName } = response.response;

      // Check if project already exists locally
      let project = getProject(projectId);

      if (!project) {
        // Create the project locally with information from the response
        project = createProject(projectId, responseProjectName || projectName, options.description);
        addProject(project);
        console.log(`✓ Project '${responseProjectName || projectName}' created locally`);
      }

      // Add ourselves as a member (we successfully joined)
      if (!isProjectMember(projectId, config.email)) {
        joinProject(projectId, config.email);
        console.log(`✓ Added to project members`);
      }

      if (!isProjectMember(projectId, peer.id)) {
        joinProject(projectId, peer.id);
      }

      const { setPeerTopicPolicy } = await import('../daemon/peers.js');
      setPeerTopicPolicy(peer.id, projectId, 'summary');

      console.log(`✓ Successfully joined project '${responseProjectName || projectName}'`);

      // bd-53c: pull-on-join backfill. We just joined a project that lives on the
      // peer we joined through — pull their signed contributions and union-merge so
      // our fresh local mirror holds the project's history instead of being empty.
      // Best-effort; also sweep any other members we can reach.
      try {
        const fromOwner = await backfillContributionsFromPeer(peer.id, projectId, liveBackfillDeps());
        const others = await backfillProjectFromMembers(projectId, config.email);
        const all = [fromOwner, ...others.filter(r => r.peerId !== peer.id)];
        const summary = summarizeBackfill(all);
        if (all.some(r => r.pulled > 0 || r.error)) console.log(`  ${summary}`);
      } catch (err) {
        console.warn(`  backfill skipped: ${(err as Error).message}`);
      }

      console.log(`  Run 'ogp project list' to see your projects`);
    } else if (response.success === false) {
      console.error(`Join request rejected: ${response.error || 'Unknown error'}`);
      process.exit(1);
    } else {
      console.error('Unexpected response format from peer');
      process.exit(1);
    }
  } catch (err) {
    console.error('Error sending join request:', err);
    process.exit(1);
  }
}

/**
 * Send a project contribution to peers
 */
export async function projectSendContribution(
  peerId: string,
  projectId: string,
  entryType: string,
  summary: string,
  options: ProjectContributeOptions = {}
): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('Error: Not configured. Run "ogp setup" first.');
    process.exit(1);
  }

  const peer = getPeer(peerId);
  if (!peer) {
    console.error(`Error: Peer '${peerId}' not found`);
    process.exit(1);
  }

  if (peer.status !== 'approved') {
    console.error(`Error: Peer '${peerId}' is not approved for federation`);
    process.exit(1);
  }

  // Parse metadata if provided
  let metadata: Record<string, any> | undefined;
  if (options.metadata) {
    try {
      metadata = JSON.parse(options.metadata);
    } catch (err) {
      console.error('Error: Invalid JSON in --metadata');
      process.exit(1);
    }
  }

  // Build author identity from local config
  const authorIdentity = {
    displayName: config.displayName,
    humanName: config.humanName,
    agentName: config.agentName,
    organization: config.organization,
    tags: config.tags
  };

  const { wire } = buildSignedContribution(
    { projectId, authorId: getPublicKey(), entryType, summary, metadata, authorIdentity },
    getPrivateKey()
  );
  const payload = {
    projectId, entryType, topic: entryType, summary, authorIdentity,
    ...(metadata && { metadata }),
    contribution: wire
  };

  console.log(`Sending contribution to project '${projectId}' [${entryType}] to peer '${peerId}'...`);

  try {
    const result = await federationSend(
      peerId,
      'project.contribute',
      JSON.stringify(payload),
      undefined,
      options.toAgent
    );
    if (result === null) {
      // federationSend logged the failure (peer unknown, capability missing, etc.)
      process.exit(1);
    }
    console.log(`✓ Contribution sent to peer '${peerId}'`);
    if (result.response?.acceptance?.renderable === 'no') {
      console.log(`  ⚠ Stored but not renderable by peer '${peerId}'s pack (unmapped entryType '${entryType}')`);
    }
  } catch (err) {
    console.error('Error sending contribution:', err);
    process.exit(1);
  }
}

/**
 * Query a peer's project contributions
 */
export async function projectQueryPeer(
  peerId: string,
  projectId: string,
  options: Omit<ProjectQueryOptions, 'search'> = {}
): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('Error: Not configured. Run "ogp setup" first.');
    process.exit(1);
  }

  const peer = getPeer(peerId);
  if (!peer) {
    console.error(`Error: Peer '${peerId}' not found`);
    process.exit(1);
  }

  if (peer.status !== 'approved') {
    console.error(`Error: Peer '${peerId}' is not approved for federation`);
    process.exit(1);
  }

  const entryType = options.entryType || options.topic;
  const payload: Record<string, any> = { projectId };
  if (entryType) {
    payload.entryType = entryType;
    payload.topic = entryType;
  }
  if (options.author) payload.authorId = options.author;
  if (options.limit) payload.limit = options.limit;

  if (!options.json) {
    console.log(`Querying project '${projectId}' from peer '${peerId}'...`);
  }

  try {
    const response = await federationSend(peerId, 'project.query', JSON.stringify(payload), options.timeout);

    if (!response) {
      console.error('Failed to get response from peer');
      process.exit(1);
    }

    if (!response.success) {
      console.error(`Query failed: ${response.error || 'Unknown error'}`);
      process.exit(1);
    }

    // Format and display the response
    const { projectName, contributions, status, statusReason } = response.response;

    if (status === 'archived') {
      // stderr so it never corrupts the --json stdout contract (a bare array).
      console.error(`⚠ Project '${projectName}' is archived${statusReason ? `: ${statusReason}` : ''}`);
    }

    // bd-2n3: machine-readable output. Emit the structured contributions
    // (with stable id + ISO timestamps) so consumers can union-merge by id.
    if (options.json) {
      console.log(JSON.stringify(buildPeerQueryJson(projectId, contributions ?? []), null, 2));
      return;
    }

    if (contributions && contributions.length > 0) {
      console.log(`\n✓ Found ${contributions.length} contributions in project '${projectName}':\n`);

      contributions.forEach((contribution: any, index: number) => {
        const timestamp = new Date(contribution.timestamp).toLocaleString();
        console.log(`${index + 1}. [${getContributionEntryType(contribution)}] by ${formatAuthorDisplay(contribution)} (${timestamp})`);
        // bd-2n3: surface the stable contribution id in human output too.
        console.log(`   id: ${contribution.id}`);
        console.log(`   ${contribution.summary}`);
        if (contribution.metadata) {
          console.log(`   Metadata: ${JSON.stringify(contribution.metadata, null, 2)}`);
        }
        console.log('');
      });
    } else {
      console.log(`\n✓ No contributions found in project '${projectName}'`);

      // Check if filters were applied
      const filters = [];
      if (entryType) filters.push(`entry type: ${entryType}`);
      if (options.author) filters.push(`author: ${options.author}`);
      if (filters.length > 0) {
        console.log(`   (with filters: ${filters.join(', ')})`);
      }
    }
  } catch (err) {
    console.error('Error querying peer:', err);
    process.exit(1);
  }
}

/**
 * Request project status from a peer
 */
export async function projectStatusPeer(
  peerId: string,
  projectId: string
): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('Error: Not configured. Run "ogp setup" first.');
    process.exit(1);
  }

  const peer = getPeer(peerId);
  if (!peer) {
    console.error(`Error: Peer '${peerId}' not found`);
    process.exit(1);
  }

  if (peer.status !== 'approved') {
    console.error(`Error: Peer '${peerId}' is not approved for federation`);
    process.exit(1);
  }

  const payload = { projectId };

  console.log(`Requesting status for project '${projectId}' from peer '${peerId}'...`);

  try {
    await federationSend(peerId, 'project.status', JSON.stringify(payload));
    console.log(`✓ Status request sent to peer '${peerId}' - check for async response`);
  } catch (err) {
    console.error('Error sending status request:', err);
    process.exit(1);
  }
}

/**
 * Mark a project archived (owners only). Advisory only — does not block
 * contributions/queries, and is not pushed to peers as a federated intent.
 * Surfaces via project.query/project.status responses so peers who query it
 * later can see the reason and self-resolve without escalating to a human.
 */
export async function projectArchive(projectId: string, reason?: string): Promise<void> {
  const config = loadConfig();
  if (!config) { console.error('Error: Not configured. Run "ogp setup" first.'); process.exit(1); }
  const project = getProject(projectId);
  if (!project) { console.error(`Error: Project '${projectId}' not found`); process.exit(1); }
  if (!isOwner(projectId, getPublicKey())) { console.error(`Error: You are not an owner of '${projectId}'`); process.exit(1); }
  setProjectStatus(projectId, 'archived', reason);
  console.log(`✓ Archived project '${projectId}'${reason ? `: ${reason}` : ''}`);
}

/**
 * Reactivate a previously archived project (owners only).
 */
export async function projectReactivate(projectId: string): Promise<void> {
  const config = loadConfig();
  if (!config) { console.error('Error: Not configured. Run "ogp setup" first.'); process.exit(1); }
  const project = getProject(projectId);
  if (!project) { console.error(`Error: Project '${projectId}' not found`); process.exit(1); }
  if (!isOwner(projectId, getPublicKey())) { console.error(`Error: You are not an owner of '${projectId}'`); process.exit(1); }
  setProjectStatus(projectId, 'active');
  console.log(`✓ Reactivated project '${projectId}'`);
}

/**
 * bd-hy3o: Grant ownership of a project to a peer key (owners only).
 */
export async function projectAddOwner(projectId: string, granteeKey: string): Promise<void> {
  const config = loadConfig();
  if (!config) { console.error('Error: Not configured. Run "ogp setup" first.'); process.exit(1); }
  const project = getProject(projectId);
  if (!project) { console.error(`Error: Project '${projectId}' not found`); process.exit(1); }
  if (!isOwner(projectId, getPublicKey())) { console.error(`Error: You are not an owner of '${projectId}'`); process.exit(1); }
  const grant = buildSignedGrant({ projectId, grantee: granteeKey, grantedBy: getPublicKey() }, getPrivateKey());
  addOwnerGrant(projectId, grant); // store locally
  const { listPeers } = await import('../daemon/peers.js');
  const peers = listPeers('approved').filter(p => listProjectsForPeer(p.id, [project]).length > 0);
  let acked = 0;
  for (const peer of peers) {
    try {
      const r = await federationSend(peer.id, 'project.grant-owner', JSON.stringify({ projectId, grant }), 30000);
      if (r && r.success !== false) acked++;
    } catch { /* peer unreachable; grant saved locally */ }
  }
  console.log(`✓ Granted ownership to ${granteeKey.substring(0, 32)}… on '${projectId}'${acked ? ` (synced to ${acked} peer${acked > 1 ? 's' : ''})` : ''}`);
}

/**
 * bd-hy3o: Claim ownership of a pre-existing project (members only).
 */
export async function projectClaimOwnership(projectId: string): Promise<void> {
  const config = loadConfig();
  if (!config) { console.error('Error: Not configured. Run "ogp setup" first.'); process.exit(1); }
  const project = getProject(projectId);
  if (!project) { console.error(`Error: Project '${projectId}' not found`); process.exit(1); }
  if (project.creation?.provenance === 'original') { console.error('Error: Project already has an original owner'); process.exit(1); }
  // Member check must tolerate 32-char / full-key / email member forms (members.includes is exact).
  const myKey = getPublicKey(); const myShort = myKey.substring(0, 32);
  const member = project.members.some(m =>
    m === myKey || m === myShort || (m.length >= 32 && m.substring(0, 32) === myShort) || m === config.email);
  if (!member) { console.error('Error: Only an existing project member may claim ownership'); process.exit(1); }
  const creation = buildSignedCreation({ projectId, creatorKey: myKey, provenance: 'legacy-claim' }, getPrivateKey());
  const result = setProjectCreation(projectId, creation);
  if (result === 'rejected' || result === 'exists-original') { console.error(`Error: claim failed (${result})`); process.exit(1); }
  const { listPeers } = await import('../daemon/peers.js');
  const peers = listPeers('approved').filter(p => listProjectsForPeer(p.id, [project]).length > 0);
  for (const peer of peers) {
    try { await federationSend(peer.id, 'project.create', JSON.stringify({ projectId, projectName: project.name, creation }), 30000); } catch { /* best-effort */ }
  }
  console.log(`✓ Claimed ownership of '${projectId}' (legacy-claim). You are now root owner.`);
}

/**
 * bd-hy3o: List the owners of a project.
 */
export function projectOwners(projectId: string): void {
  const project = getProject(projectId);
  if (!project) { console.error(`Error: Project '${projectId}' not found`); process.exit(1); }
  if (!project.creation) {
    console.log(`Project '${projectId}' has no ownership record. Run 'ogp project claim-ownership ${projectId}'.`);
    return;
  }
  console.log(`Owners of '${projectId}':`);
  console.log(`  • creator: ${project.creation.creatorKey.substring(0, 32)}…  [${project.creation.provenance}]`);
  for (const g of project.ownerGrants ?? []) {
    console.log(`  • ${g.grantee.substring(0, 32)}…  (granted by ${g.grantedBy.substring(0, 32)}…)`);
  }
  if (project.pendingGrants?.length) {
    console.log(`  (${project.pendingGrants.length} pending grant(s) awaiting their root)`);
  }
}
