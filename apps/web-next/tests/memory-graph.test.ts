import {
  readBrowserGroupDetail, readBrowserGroupDirectory, readBrowserHistory, readBrowserMemoryDetail,
  readBrowserRepresentation, readMemoryGraphPage,
} from '../src/lib/memory-graph-api';
import { httpRequest } from '../src/lib/http';
import { PROJECT_ID } from './memory-fixtures';

jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn() }));
const request = httpRequest as jest.MockedFunction<typeof httpRequest>;
const SIGNAL = new AbortController().signal;
const MEMORY_ID = 'a'.repeat(64);
const MEMORY_ID_2 = 'b'.repeat(64);
const REPRESENTATION_ID = 'c'.repeat(64);

function page(total = 1) {
  return { total, total_kind: 'exact', loaded: Math.min(total, 1), next_cursor: '', partial: false, truncated: false, truncation_reason: '' };
}

function graphNode(memoryId: string, label: string) {
  return {
    memory_id: memoryId, kind: 'procedure', scope: 'actor_private', status: 'active',
    active_resolution: 'R0', available_resolution: 'R0', label, preview: '预览', search_tags: ['标签'],
    label_resolution: 'R0', confidence_present: false, contradiction_count: 0, supersession_count: 0,
    anchor_state: 'none', boundary: false, created_at: '2026-10-27T16:00:52.193Z', updated_at: '2026-10-27T16:00:52.193Z',
  };
}

function graphWire() {
  return {
    engine: {
      target: { workspace_id: 'wayward-disciples' },
      nodes: [graphNode(MEMORY_ID, '记忆甲'), graphNode(MEMORY_ID_2, '记忆乙')],
      edges: [{ relation_id: 'r1', from_id: MEMORY_ID, to_id: MEMORY_ID_2, type: 'supports', created_at: '2026-10-27T16:00:52.193Z' }],
      navigation_edges: [{ link_id: 'l1', from_id: MEMORY_ID, to_id: MEMORY_ID_2 }],
      node_page: page(2), edge_page: page(1), omitted_edge_count: 0,
    },
    trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: '建议+出处',
  };
}

function representation() {
  return {
    representation_id: REPRESENTATION_ID, resolution: 'R0', revision_id: 'revision', mutation_id: 'mutation',
    source_ref: '', current: true, body: '正文', digest: 'digest', original_bytes: 4,
    body_truncated: false, created_at: '2026-10-27T16:00:52.193Z',
  };
}

function detailWire() {
  type Slot = { resolution: string; state: string; active: boolean; current: ReturnType<typeof representation> | null; historical_count: number };
  const ladder: Slot[] = [
    { resolution: 'R0', state: 'current_materialized', active: true, current: representation(), historical_count: 0 },
    ...['R1', 'R2', 'R3', 'R4'].map((resolution): Slot => ({
      resolution, state: 'beyond_available', active: false, current: null, historical_count: 0,
    })),
  ];
  return {
    engine: {
      memory: {
        memory_id: MEMORY_ID, kind: 'procedure', scope: 'actor_private', status: 'active',
        active_resolution: 'R0', available_resolution: 'R0',
        provenance: { source_type: 'hument.formation.agent_nomination', source_ref: 'formation:job' },
        confidence_present: false, confidence: null, evidence: ['formation:job'], contradiction: [], supersession: [],
        created_at: '2026-10-27T16:00:52.193Z', updated_at: '2026-10-27T16:00:52.193Z', head_memory_id: MEMORY_ID,
      },
      sections: {
        representations: { page: page(5), ladder },
        anchors: { page: page(0), items: [] },
        relations: { page: page(0), items: [], authority: 'formal', preview_scalars: 160 },
      },
    },
    trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: '建议+出处',
  };
}

beforeEach(() => request.mockReset());

describe('Memory graph page contract', () => {
  it('consumes only platform membership for nodes visible on this graph page', async () => {
    const wire = graphWire();
    Object.assign(wire.engine, { memberships: [{ group_id: 'upstream-private-group', memory_id: MEMORY_ID }] });
    request.mockResolvedValue({ ...wire, groupMemberships: [{ groupId: 'visible-group', memoryId: MEMORY_ID }] });
    const { page: result } = await readMemoryGraphPage('token', PROJECT_ID, SIGNAL);
    expect(result.memberships).toEqual([{ group_id: 'visible-group', memory_id: MEMORY_ID }]);
    request.mockResolvedValue({ ...wire, groupMemberships: [{ groupId: 'visible-group', memoryId: 'outside-page' }] });
    await expect(readMemoryGraphPage('token', PROJECT_ID, SIGNAL)).rejects.toThrow('不在本页节点内');
  });
  it('keeps only the edge fields projectGraph owns and uses the engine workspace key', async () => {
    request.mockResolvedValue(graphWire());
    const { spaceKey, page: graphPage } = await readMemoryGraphPage('token', PROJECT_ID, SIGNAL);
    expect(spaceKey).toBe('wayward-disciples');
    expect(graphPage.nodes).toHaveLength(2);
    expect(graphPage.edges).toEqual([{ relation_id: 'r1', from_id: MEMORY_ID, to_id: MEMORY_ID_2, type: 'supports' }]);
    expect(graphPage.navigation_edges).toEqual([{ link_id: 'l1', from_id: MEMORY_ID, to_id: MEMORY_ID_2 }]);
    expect(graphPage.omitted_edge_count).toBe(0);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: `/memory/projects/${PROJECT_ID}/views/graph` }));
  });

  it('fails closed on unknown relation types and broken projections', async () => {
    const wire = graphWire();
    wire.engine.edges[0].type = 'invented';
    request.mockResolvedValue(wire);
    await expect(readMemoryGraphPage('token', PROJECT_ID, SIGNAL)).rejects.toThrow('type');
    const brokenPage = graphWire();
    brokenPage.engine.node_page.total_kind = 'estimated';
    request.mockResolvedValue(brokenPage);
    await expect(readMemoryGraphPage('token', PROJECT_ID, SIGNAL)).rejects.toThrow('total_kind');
  });

  it('refuses a non-UUID project before any request', async () => {
    await expect(readMemoryGraphPage('token', 'not-a-uuid', SIGNAL)).rejects.toThrow('项目 ID 不合法');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Memory browser group contract', () => {
  it('derives labels from authorized IDs and sends only a platform cursor', async () => {
    request.mockResolvedValueOnce({ groupIds: ['allowed-group'], name: 'private-title' });
    expect(await readBrowserGroupDirectory('token', PROJECT_ID, SIGNAL)).toEqual([
      { group_id: 'allowed-group', name: '记忆群 ed-group' },
    ]);
    request.mockResolvedValue({
      groupId: 'allowed-group', name: 'private-title', membership_revision: 3,
      members: [{ memoryId: MEMORY_ID }], visibleMemberCount: 2, nextCursor: 'next-cursor',
    });
    const result = await readBrowserGroupDetail('token', PROJECT_ID, 'allowed-group', 'platform-cursor', SIGNAL);
    expect(result).toEqual({ members: [{ memory_id: MEMORY_ID }], visible_member_count: 2,
      next_cursor: 'next-cursor', summary: [], support: [], support_status: '', relations: [] });
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
      path: `/memory/projects/${PROJECT_ID}/views/groups/allowed-group?cursor=platform-cursor`, signal: SIGNAL,
    }));
    await expect(readBrowserGroupDetail('token', PROJECT_ID, 'other-group', '', SIGNAL)).rejects.toThrow('与请求不符');
  });
});

describe('Memory browser detail contract', () => {
  it('passes the engine memory through and keeps the five-slot ladder', async () => {
    request.mockResolvedValue(detailWire());
    const detail = await readBrowserMemoryDetail('token', PROJECT_ID, MEMORY_ID, SIGNAL);
    expect(detail.memory.memory_id).toBe(MEMORY_ID);
    expect(detail.memory.provenance.source_ref).toBe('formation:job');
    expect(detail.sections.representations.ladder).toHaveLength(5);
    expect(detail.sections.relations.authority).toBe('formal');
  });

  it('rejects a mismatched memory identity and a state/current contradiction', async () => {
    request.mockResolvedValue(detailWire());
    await expect(readBrowserMemoryDetail('token', PROJECT_ID, MEMORY_ID_2, SIGNAL)).rejects.toThrow('与请求不符');
    const contradictory = detailWire();
    contradictory.engine.sections.representations.ladder[0].current = null;
    request.mockResolvedValue(contradictory);
    await expect(readBrowserMemoryDetail('token', PROJECT_ID, MEMORY_ID, SIGNAL)).rejects.toThrow('state 与 current 不一致');
    const shortened = detailWire();
    shortened.engine.sections.representations.ladder = shortened.engine.sections.representations.ladder.slice(0, 4);
    request.mockResolvedValue(shortened);
    await expect(readBrowserMemoryDetail('token', PROJECT_ID, MEMORY_ID, SIGNAL)).rejects.toThrow('五个槽位');
  });

  it('normalizes engine-version gaps the component can survive: missing head id and relations authority', async () => {
    const wire = detailWire();
    delete (wire.engine.memory as unknown as Record<string, unknown>).head_memory_id;
    delete (wire.engine.sections.relations as unknown as Record<string, unknown>).authority;
    request.mockResolvedValue(wire);
    const detail = await readBrowserMemoryDetail('token', PROJECT_ID, MEMORY_ID, SIGNAL);
    expect(detail.memory.head_memory_id).toBe(MEMORY_ID);
    expect(detail.sections.relations.authority).toBe('formal');
  });

  it('rejects non-string evidence arrays instead of letting the component crash later', async () => {
    const wire = detailWire() as unknown as { engine: { memory: Record<string, unknown> } };
    wire.engine.memory.evidence = [42];
    request.mockResolvedValue(wire);
    await expect(readBrowserMemoryDetail('token', PROJECT_ID, MEMORY_ID, SIGNAL)).rejects.toThrow('evidence');
  });
});

describe('Browser representation and history contracts', () => {
  it('narrows the resolution union and keeps the body verbatim', async () => {
    request.mockResolvedValue({
      engine: { representation: representation() },
      trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: '建议+出处',
    });
    const body = await readBrowserRepresentation('token', PROJECT_ID, MEMORY_ID, REPRESENTATION_ID, SIGNAL);
    expect(body).toMatchObject({ representation_id: REPRESENTATION_ID, resolution: 'R0', body: '正文' });
    const invalidResolution = representation();
    invalidResolution.resolution = 'R9';
    request.mockResolvedValue({
      engine: { representation: invalidResolution },
      trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: '建议+出处',
    });
    await expect(readBrowserRepresentation('token', PROJECT_ID, MEMORY_ID, REPRESENTATION_ID, SIGNAL)).rejects.toThrow('resolution');
  });

  it('forwards the history cursor and keeps old revisions read-only', async () => {
    const engine = {
      memory_id: MEMORY_ID, resolution: 'R0', page: page(2),
      items: [{
        representation_id: REPRESENTATION_ID, resolution: 'R0', revision_id: 'r', mutation_id: 'm', current: false,
        preview: '旧正文', digest: 'd', original_bytes: 6, preview_truncated: false, created_at: '2026-10-27T16:00:52.193Z',
      }],
    };
    request.mockResolvedValue({ engine, trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: '建议+出处' });
    const history = await readBrowserHistory('token', PROJECT_ID, MEMORY_ID, 'R0', 'cursor-1', SIGNAL);
    expect(history.items).toHaveLength(1);
    expect(history.page.total).toBe(2);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: expect.stringContaining('cursor=cursor-1') }));
  });
});
