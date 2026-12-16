import { describe, expect, it } from "bun:test";
import {
  computeDashboardListEtag,
  computeWorkflowListEtag,
  isEtagMatch,
} from "./listFingerprint";
import { createConditionalJsonFetcher } from "./conditionalFetch";
import type { EffectiveAccessContext } from "./groupAuth";

const BASE_CTX: EffectiveAccessContext = {
  sub: "user-1",
  username: "alice",
  idpRole: "admin",
  platformRole: "admin",
  simulatedRole: null,
  isAdmin: true,
  hasAdminClaim: true,
  isSimulating: false,
  disableOwnerBypass: false,
  disabledGroups: [],
  allGrants: [{ group: "eng", rights: ["view", "write"], source: "db", raw: "eng:(view,write)", active: true }],
  activeGrants: [{ group: "eng", rights: ["view", "write"], source: "db", raw: "eng:(view,write)", active: true }],
  capabilities: {
    canAccessLibrary: true,
    canEditDashboards: true,
    canManageWorkflows: true,
    canUseRequests: true,
    canManageConnections: true,
    canManageCAs: true,
    canManageProtos: true,
    canManageDatabase: true,
    canManageGroups: true,
  },
};

function createMockFingerprintDb(state: {
  workflows?: any[];
  dashboards?: any[];
  votes?: { workflow?: any[]; dashboard?: any[] };
  throwVoteMissing?: boolean;
}) {
  return {
    async query(sql: string, vars?: Record<string, any>) {
      if (sql.includes("FROM vote")) {
        if (state.throwVoteMissing) {
          throw new Error("Table vote does not exist");
        }
        const kind = vars?.kind === "dashboard" ? "dashboard" : "workflow";
        return [state.votes?.[kind] || []];
      }
      if (sql.includes("FROM workflow")) {
        return [state.workflows || []];
      }
      if (sql.includes("FROM dashboard")) {
        return [state.dashboards || []];
      }
      return [[]];
    },
  };
}

describe("listFingerprint & conditional auto-refresh fetcher", () => {
  it("computes stable ETags and changes when items, votes, query, or user context change", async () => {
    const state = {
      workflows: [
        { id: "workflow:1", updated_at: "2026-12-16T10:00:00Z", name: "A", owner: "u1", visibility: "private", tags: ["ops"] },
      ],
      votes: { workflow: [{ c: 1, s: 1, m: "2026-12-16T10:05:00Z" }] },
    };
    const db = createMockFingerprintDb(state);

    const e1 = await computeWorkflowListEtag(db, BASE_CTX, "");
    const e2 = await computeWorkflowListEtag(db, BASE_CTX, "");
    expect(e1).toBe(e2);
    expect(e1.startsWith('W/"wf-')).toBe(true);

    // Matching If-None-Match headers (weak, strong, wildcard, list)
    expect(isEtagMatch(new Request("http://local/api/workflows", { headers: { "If-None-Match": e1 } }), e1)).toBe(true);
    expect(isEtagMatch(new Request("http://local/api/workflows", { headers: { "If-None-Match": e1.replace(/^W\//, "") } }), e1)).toBe(true);
    expect(isEtagMatch(new Request("http://local/api/workflows", { headers: { "If-None-Match": `W/"other", ${e1}` } }), e1)).toBe(true);
    expect(isEtagMatch(new Request("http://local/api/workflows", { headers: { "If-None-Match": "*" } }), e1)).toBe(true);
    expect(isEtagMatch(new Request("http://local/api/workflows", { headers: { "If-None-Match": 'W/"wf-deadbeef"' } }), e1)).toBe(false);

    // Query change produces distinct ETag
    const eQuery = await computeWorkflowListEtag(db, BASE_CTX, "solid");
    expect(eQuery).not.toBe(e1);

    // Deleting a workflow changes ETag
    state.workflows = [];
    const eDeleted = await computeWorkflowListEtag(db, BASE_CTX, "");
    expect(eDeleted).not.toBe(e1);

    // Casting a vote changes ETag
    state.votes.workflow = [{ c: 2, s: 2, m: "2026-12-16T10:06:00Z" }];
    const eVoted = await computeWorkflowListEtag(db, BASE_CTX, "");
    expect(eVoted).not.toBe(eDeleted);
  });

  it("handles missing vote table gracefully and differentiates libraryOnly on dashboard ETags", async () => {
    const db = createMockFingerprintDb({
      dashboards: [
        { id: "dashboard:d1", updated_at: "2026-12-16T10:00:00Z", name: "Ops", isPublic: true, tags: ["public"], content_tags: [] },
      ],
      throwVoteMissing: true,
    });

    const eMgmt = await computeDashboardListEtag(db, BASE_CTX, "", false);
    const eLib = await computeDashboardListEtag(db, BASE_CTX, "", true);
    expect(eMgmt.startsWith('W/"db-')).toBe(true);
    expect(eLib.startsWith('W/"db-')).toBe(true);
    expect(eMgmt).not.toBe(eLib);
  });

  it("sends If-None-Match and skips data parsing/updates on 304 Not Modified", async () => {
    const seenHeaders: Array<string | null> = [];
    let serverVersion = 1;

    const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const reqHeaders = new Headers(init?.headers);
      const inm = reqHeaders.get("If-None-Match");
      seenHeaders.push(inm);
      const currentEtag = `W/"wf-v${serverVersion}"`;
      if (inm === currentEtag) {
        return new Response(null, { status: 304, headers: { ETag: currentEtag } });
      }
      return new Response(JSON.stringify({ success: true, data: [{ id: `v${serverVersion}` }] }), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: currentEtag },
      });
    }) as typeof fetch;

    const fetcher = createConditionalJsonFetcher<any[]>((json) => json.data);

    // 1. First poll -> 200 OK & caches ETag
    const r1 = await fetcher.fetchIfChanged("/api/workflows", { fetchImpl: mockFetch });
    expect(r1.changed).toBe(true);
    if (r1.changed) expect(r1.data).toEqual([{ id: "v1" }]);
    expect(seenHeaders[0]).toBeNull();

    // 2. Second poll with unchanged ETag -> 304 Not Modified
    const r2 = await fetcher.fetchIfChanged("/api/workflows", { fetchImpl: mockFetch });
    expect(r2.changed).toBe(false);
    expect(seenHeaders[1]).toBe('W/"wf-v1"');

    // 3. Server changes -> 200 OK with new data & updated ETag
    serverVersion = 2;
    const r3 = await fetcher.fetchIfChanged("/api/workflows", { fetchImpl: mockFetch });
    expect(r3.changed).toBe(true);
    if (r3.changed) expect(r3.data).toEqual([{ id: "v2" }]);
    expect(fetcher.getEtag("/api/workflows")).toBe('W/"wf-v2"');
  });
});
