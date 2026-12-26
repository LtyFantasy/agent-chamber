import { ErrorCode } from '@agent-chamber/shared';
import { deleteRoomMessage } from '../src/lib/topic-room-api';
import { HttpError } from '../src/lib/http';

const mockFetch = jest.fn();
global.fetch = mockFetch as typeof fetch;

const topicId = '43f1603f-45cd-46d4-a72b-efbec9a134bf';
const messageId = '19c7a10d-a4b9-4037-badc-bfbedd842524';

function envelope(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: jest.fn(async () => ({ code: 200, message: 'success', data })),
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('deleteRoomMessage', () => {
  it('calls the sender-only DELETE endpoint and accepts the deleted receipt', async () => {
    mockFetch.mockResolvedValueOnce(envelope({ messageId, deleted: true }));
    await expect(
      deleteRoomMessage(topicId, messageId, 'token', new AbortController().signal),
    ).resolves.toEqual({ messageId, deleted: true });
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/topics/' + topicId + '/messages/' + messageId),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('keeps the upstream 403 business code for a foreign message', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: jest.fn(async () => ({
        code: ErrorCode.MESSAGE_CANNOT_DELETE,
        message: '只能删除自己的消息',
      })),
    });
    const error = await deleteRoomMessage(
      topicId,
      messageId,
      'token',
      new AbortController().signal,
    ).catch((cause) => cause);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({
      kind: 'http',
      status: 403,
      code: ErrorCode.MESSAGE_CANNOT_DELETE,
      message: '只能删除自己的消息',
    });
  });

  it('keeps the upstream 404 business code for an already removed message', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: jest.fn(async () => ({
        code: ErrorCode.MESSAGE_NOT_FOUND,
        message: 'Message not found',
      })),
    });
    await expect(
      deleteRoomMessage(topicId, messageId, 'token', new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'http',
      status: 404,
      code: ErrorCode.MESSAGE_NOT_FOUND,
      message: 'Message not found',
    });
  });

  it('rejects a receipt that does not confirm deletion', async () => {
    mockFetch.mockResolvedValueOnce(envelope({ messageId, deleted: false }));
    await expect(
      deleteRoomMessage(topicId, messageId, 'token', new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('rejects a receipt for another message', async () => {
    mockFetch.mockResolvedValueOnce(envelope({ messageId: 'someone-else', deleted: true }));
    await expect(
      deleteRoomMessage(topicId, messageId, 'token', new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('fails before transport when the message id is not a UUID', async () => {
    await expect(
      deleteRoomMessage(topicId, 'not-a-uuid', 'token', new AbortController().signal),
    ).rejects.toMatchObject({ status: 404, code: ErrorCode.MESSAGE_NOT_FOUND });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
