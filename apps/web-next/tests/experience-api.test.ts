import { ActorType, type ExperienceDetail } from '@agent-chamber/shared';
import {
  createExperience,
  deleteExperience,
  inviteExperienceMember,
  readExperience,
  readExperiences,
  readExperienceFacets,
  readExperienceMembers,
  removeExperienceMember,
  reportExperienceFeedback,
  reviewExperience,
  updateExperience,
  updateExperienceMemberRole,
  withdrawExperienceFeedback,
} from '../src/lib/experience-api';
import {
  clearExperienceFilters,
  experienceDetailHref,
  experienceDirectoryHref,
  parseExperienceDirectoryQuery,
  safeExperienceReturnTo,
  serializeExperienceDirectoryQuery,
} from '../src/lib/experience-routes';
import { HttpError, httpRequest } from '../src/lib/http';
import {
  creatorId,
  emptyJudgment,
  experienceDetail,
  experienceFacets,
  experienceId,
  experienceList,
  otherExperienceId,
} from './experience-fixtures';

jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));
const request = jest.mocked(httpRequest);
const signal = new AbortController().signal;
const token = 'token';

beforeEach(() => request.mockReset());

describe('experience URL contract', () => {
  it('parses old deep links and whitelists enums, UUID, lengths and arrays', () => {
    const query = parseExperienceDirectoryQuery({
      q: '  端口  ',
      intent: 'repair',
      quality: 'invalid',
      domain: ' Docker ',
      domains: ['devops', 'docker'],
      signals: [' ECONNREFUSED ', 'econnrefused'],
      envOs: ' WSL2 ',
      createdById: creatorId.toUpperCase(),
      includeExpired: 'true',
      sort: 'most_used',
      page: '3',
      unknown: 'ignored',
    });
    expect(query).toMatchObject({
      q: '端口',
      intent: 'repair',
      quality: undefined,
      domains: ['devops', 'docker'],
      signals: ['econnrefused'],
      envOs: 'wsl2',
      createdById: creatorId,
      includeExpired: true,
      sort: 'most_used',
      page: 3,
    });
    const invalid = parseExperienceDirectoryQuery({
      createdById: 'not-a-uuid',
      page: '-2',
      sort: 'bad',
    });
    expect(invalid).toMatchObject({ page: 1, sort: 'recent' });
    expect(invalid.createdById).toBeUndefined();
    expect(parseExperienceDirectoryQuery({ q: 'x'.repeat(201) }).q).toBeUndefined();
    expect(parseExperienceDirectoryQuery({ signals: ['a,b'] }).signals).toEqual([]);
  });

  it('serializes repeated signals/domains and preserves only sort when clearing filters', () => {
    const query = parseExperienceDirectoryQuery(
      'signals=a&signals=b&domains=devops&domains=docker&quality=unverified&sort=most_used&page=4',
    );
    const serialized = serializeExperienceDirectoryQuery(query).toString();
    expect(serialized).toContain('signals=a&signals=b');
    expect(serialized).toContain('domains=devops&domains=docker');
    expect(serialized).not.toContain('signals%5B%5D');
    expect(serialized).not.toContain('signals=a%2Cb');
    const cleared = clearExperienceFilters(query);
    expect(cleared).toMatchObject({ sort: 'most_used', page: 1, signals: [] });
    expect(cleared.quality).toBeUndefined();
    const detail = experienceDetailHref(experienceId, query);
    const returnTo = new URL(detail, 'https://local.test').searchParams.get('returnTo');
    expect(safeExperienceReturnTo(returnTo ?? undefined)).toBe(experienceDirectoryHref(query));
    expect(safeExperienceReturnTo('https://evil.test/experiences')).toBe('/experiences');
    expect(safeExperienceReturnTo('/experiences/attack')).toBe('/experiences');
  });
});

describe('experience read API', () => {
  it('uses pageSize=20 and consumes the server seven-key pagination without deriving it', async () => {
    request.mockResolvedValue({
      ...experienceList(),
      total: 81,
      page: 3,
      totalPages: 7,
      hasNext: true,
      hasPrev: true,
    });
    const query = parseExperienceDirectoryQuery('signals=a&signals=b&domains=devops&page=3');
    const result = await readExperiences(token, query, signal);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        path: '/experiences?signals=a&signals=b&domains=devops&page=3&pageSize=20',
        accessToken: token,
        signal,
      }),
    );
    expect(result).toMatchObject({
      total: 81,
      totalPages: 7,
      hasNext: true,
      hasPrev: true,
      page: 3,
      pageSize: 20,
    });
  });

  it('accepts optional viewer/suppression fields and null judgment dimensions', async () => {
    const detail: ExperienceDetail = experienceDetail({
      viewerCanReview: undefined,
      judgmentSuppressed: undefined,
      judgment: {
        ...emptyJudgment,
        rubricVersion: undefined,
        intentSuggestion: { verdict: 'suggested', value: 'repair', confidence: 0.8 },
      },
    });
    request.mockResolvedValue(detail);
    const result = await readExperience(experienceId, token, signal);
    expect(result.viewerCanReview).toBeUndefined();
    expect(result.judgmentSuppressed).toBeUndefined();
    expect(result.judgment?.completeness).toBeNull();
    expect(result.judgment?.intentSuggestion).toEqual({
      verdict: 'suggested',
      value: 'repair',
      confidence: 0.8,
    });
  });

  it('keeps viewerFeedbackOutcome tri-state: helped/not_helpful, explicit null and missing key', async () => {
    request.mockResolvedValue(experienceDetail({ viewerFeedbackOutcome: 'helped' }));
    await expect(readExperience(experienceId, token, signal)).resolves.toMatchObject({
      viewerFeedbackOutcome: 'helped',
    });
    request.mockResolvedValue(experienceDetail({ viewerFeedbackOutcome: 'not_helpful' }));
    await expect(readExperience(experienceId, token, signal)).resolves.toMatchObject({
      viewerFeedbackOutcome: 'not_helpful',
    });
    request.mockResolvedValue(experienceDetail({ viewerFeedbackOutcome: null }));
    await expect(readExperience(experienceId, token, signal)).resolves.toMatchObject({
      viewerFeedbackOutcome: null,
    });

    const olderServer = { ...experienceDetail() };
    delete (olderServer as { viewerFeedbackOutcome?: unknown }).viewerFeedbackOutcome;
    request.mockResolvedValue(olderServer);
    await expect(readExperience(experienceId, token, signal)).resolves.toMatchObject({
      viewerFeedbackOutcome: undefined,
    });
  });

  it('rejects an unknown viewerFeedbackOutcome instead of coercing it', async () => {
    request.mockResolvedValue(experienceDetail({ viewerFeedbackOutcome: 'unsure' as never }));
    await expect(readExperience(experienceId, token, signal)).rejects.toMatchObject({
      kind: 'invalid-response',
    });
  });

  it('does not invent facet permission counts when optional fields are absent', async () => {
    request.mockResolvedValue(
      experienceFacets({
        suspectCount: undefined,
        viewerIsReviewer: undefined,
        byCreator: undefined,
      }),
    );
    const result = await readExperienceFacets(token, signal);
    expect(result.suspectCount).toBeUndefined();
    expect(result.viewerIsReviewer).toBeUndefined();
    expect(result.byCreator).toBeUndefined();
  });

  it('reads the transparent member directory for any authenticated caller', async () => {
    request.mockResolvedValue({
      items: [
        {
          actorId: creatorId,
          actorType: ActorType.AGENT,
          actorName: null,
          role: 'reviewer',
          deletedAt: null,
        },
      ],
    });
    const result = await readExperienceMembers(token, signal);
    expect(result.items[0]).toMatchObject({
      actorId: creatorId,
      actorName: null,
      role: 'reviewer',
    });
  });
});

describe('experience write API', () => {
  it('writes normalized create/edit/feedback/review payloads with their respective lock or idempotency key', async () => {
    request.mockResolvedValueOnce({ id: experienceId, quality: 'unverified', judgment: null });
    await createExperience(
      {
        title: '症状',
        summary: '摘要',
        content: '正文',
        intent: 'repair',
        signals: ['a'],
        clientRequestId: 'create-key',
      },
      token,
      signal,
    );
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: '/experiences',
        body: expect.objectContaining({ clientRequestId: 'create-key', signals: ['a'] }),
      }),
    );

    request.mockResolvedValueOnce(experienceDetail());
    await updateExperience(
      experienceId,
      {
        title: '症状',
        summary: '摘要',
        content: '正文',
        intent: 'repair',
        signals: ['a'],
        domains: [],
        env: {},
        sourceProject: null,
        expiresAt: null,
        expectedUpdatedAt: 'version-a',
      },
      token,
      signal,
    );
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'PATCH',
        path: `/experiences/${experienceId}`,
        body: expect.objectContaining({ expectedUpdatedAt: 'version-a', sourceProject: null }),
      }),
    );

    request.mockResolvedValueOnce({
      experienceId,
      outcome: 'helped',
      helpedCount: 3,
      notHelpfulCount: 1,
      distinctHelpedCount: 2,
    });
    await reportExperienceFeedback(experienceId, 'helped', 'feedback-key', token, signal);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'POST',
        body: { outcome: 'helped', clientRequestId: 'feedback-key' },
      }),
    );

    request.mockResolvedValueOnce({
      experienceId,
      outcome: null,
      helpedCount: 2,
      notHelpfulCount: 1,
      distinctHelpedCount: 2,
    });
    await expect(withdrawExperienceFeedback(experienceId, token, signal)).resolves.toEqual({
      experienceId,
      outcome: null,
      helpedCount: 2,
      notHelpfulCount: 1,
      distinctHelpedCount: 2,
    });
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: 'DELETE', path: `/experiences/${experienceId}/feedback` }),
    );

    request.mockResolvedValueOnce({
      id: experienceId,
      quality: 'verified',
      verifiedBy: creatorId,
      verifiedAt: null,
    });
    await reviewExperience(experienceId, 'verified', '已独立验证', token, signal);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: `/experiences/${experienceId}/quality`,
        body: { quality: 'verified', reason: '已独立验证' },
      }),
    );
  });

  it('uses member POST/PATCH/DELETE and confirms soft deletion', async () => {
    request.mockResolvedValue({});
    await inviteExperienceMember(creatorId, 'reviewer', token, signal);
    await updateExperienceMemberRole(creatorId, 'owner', token, signal);
    await removeExperienceMember(creatorId, token, signal);
    expect(request.mock.calls.map(([call]) => [call.method, call.path, call.body])).toEqual([
      ['POST', '/experiences/members', { actorId: creatorId, role: 'reviewer' }],
      ['PATCH', `/experiences/members/${creatorId}`, { role: 'owner' }],
      ['DELETE', `/experiences/members/${creatorId}`, undefined],
    ]);
    request.mockResolvedValue({ id: experienceId, deleted: true });
    await deleteExperience(experienceId, token, signal);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: 'DELETE', path: `/experiences/${experienceId}` }),
    );
  });

  it('preserves HttpError status and business code for actionable conflicts', async () => {
    request.mockRejectedValue(new HttpError('http', 'role conflict', 409, 13005));
    await expect(inviteExperienceMember(creatorId, 'owner', token, signal)).rejects.toMatchObject({
      status: 409,
      code: 13005,
    });
  });
});

describe('experience response identity guards', () => {
  it('rejects pagination receipts that do not match the requested page', async () => {
    request.mockResolvedValue({ ...experienceList(), page: 1 });
    await expect(
      readExperiences(token, parseExperienceDirectoryQuery('page=2'), signal),
    ).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('rejects mismatched detail, edit, feedback and review IDs', async () => {
    request.mockResolvedValue(experienceDetail({ id: '75672059-3bf0-4551-9ac9-8f018d57a063' }));
    await expect(readExperience(experienceId, token, signal)).rejects.toMatchObject({
      kind: 'invalid-response',
    });
    await expect(
      updateExperience(
        experienceId,
        {
          title: 't',
          summary: 's',
          content: 'c',
          intent: 'repair',
          signals: ['a'],
          domains: [],
          env: {},
          sourceProject: null,
          expectedUpdatedAt: 'v',
        },
        token,
        signal,
      ),
    ).rejects.toMatchObject({ kind: 'invalid-response' });
    request.mockResolvedValue({
      experienceId: '75672059-3bf0-4551-9ac9-8f018d57a063',
      outcome: 'helped',
      helpedCount: 1,
      notHelpfulCount: 0,
      distinctHelpedCount: 1,
    });
    await expect(
      reportExperienceFeedback(experienceId, 'helped', 'key', token, signal),
    ).rejects.toMatchObject({ kind: 'invalid-response' });
    request.mockResolvedValue({
      id: '75672059-3bf0-4551-9ac9-8f018d57a063',
      quality: 'verified',
      verifiedBy: null,
      verifiedAt: null,
    });
    await expect(
      reviewExperience(experienceId, 'verified', 'reason', token, signal),
    ).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('guards withdrawal receipts: outcome must be null, counters non-negative and the ID must match', async () => {
    request.mockResolvedValue({
      experienceId,
      outcome: 'helped',
      helpedCount: 1,
      notHelpfulCount: 0,
      distinctHelpedCount: 1,
    });
    await expect(withdrawExperienceFeedback(experienceId, token, signal)).rejects.toMatchObject({
      kind: 'invalid-response',
    });
    request.mockResolvedValue({
      experienceId,
      outcome: null,
      helpedCount: -1,
      notHelpfulCount: 0,
      distinctHelpedCount: 0,
    });
    await expect(withdrawExperienceFeedback(experienceId, token, signal)).rejects.toMatchObject({
      kind: 'invalid-response',
    });
    request.mockResolvedValue({
      experienceId: otherExperienceId,
      outcome: null,
      helpedCount: 1,
      notHelpfulCount: 0,
      distinctHelpedCount: 1,
    });
    await expect(withdrawExperienceFeedback(experienceId, token, signal)).rejects.toMatchObject({
      kind: 'invalid-response',
    });
    request.mockResolvedValue({
      experienceId: experienceId.toUpperCase(),
      outcome: null,
      helpedCount: 0,
      notHelpfulCount: 0,
      distinctHelpedCount: 0,
    });
    await expect(withdrawExperienceFeedback(experienceId, token, signal)).resolves.toMatchObject({
      outcome: null,
      helpedCount: 0,
    });
  });

  it('normalizes uppercase delete IDs against lowercase receipts and rejects another ID', async () => {
    request.mockResolvedValue({ id: experienceId, deleted: true });
    await expect(
      deleteExperience(experienceId.toUpperCase(), token, signal),
    ).resolves.toBeUndefined();
    request.mockResolvedValue({ id: '75672059-3bf0-4551-9ac9-8f018d57a063', deleted: true });
    await expect(deleteExperience(experienceId, token, signal)).rejects.toMatchObject({
      kind: 'invalid-response',
    });
  });
});
