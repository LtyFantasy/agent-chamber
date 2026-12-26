import type { DocSpaceTransferSummary } from '@agent-chamber/shared';
import { Api } from './api';
import { downloadTransferBlob, uploadTransferFile } from './docspace-transfer';

jest.mock('./api', () => ({
  Api: {
    docs: { transfers: { get: jest.fn(), uploadPart: jest.fn(), completeUpload: jest.fn() } },
  },
}));
const api = Api.docs.transfers as jest.Mocked<typeof Api.docs.transfers>;
const checkpoint = (
  bytes: number,
  part: number,
  overrides: Partial<DocSpaceTransferSummary> = {},
) =>
  ({
    id: 'job',
    spaceId: 'space',
    kind: 'import',
    status: 'uploading',
    fileName: 'backup.zip',
    sizeBytes: 10,
    counters: {
      uploadedBytes: bytes,
      totalItems: 0,
      succeededItems: 0,
      failedItems: 0,
      processedBytes: 0,
    },
    nextPart: part,
    maxPartBytes: 4,
    ...overrides,
  }) as DocSpaceTransferSummary;
/** jsdom Blob deliberately has no whole-file text helper; read only captured small test slices. */
const read = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });

beforeEach(() => jest.clearAllMocks());
afterEach(() => jest.useRealTimers());

describe('original file chunks and server checkpoints', () => {
  it('uses uploadedBytes, not nextPart times the cap, and preserves original bytes', async () => {
    const file = new File(['0123456789'], 'backup.zip');
    api.get.mockResolvedValue(checkpoint(3, 1));
    api.uploadPart.mockResolvedValueOnce(checkpoint(7, 2)).mockResolvedValueOnce(checkpoint(10, 3));
    api.completeUpload.mockResolvedValue(checkpoint(10, 3, { status: 'queued' }));
    const observed = jest.fn();
    await uploadTransferFile('space', 'job', file, new AbortController().signal, observed);
    expect(api.uploadPart.mock.calls.map((call) => call[2])).toEqual([1, 2]);
    expect(await read(api.uploadPart.mock.calls[0][3])).toBe('3456');
    expect(await read(api.uploadPart.mock.calls[1][3])).toBe('789');
    expect(observed).toHaveBeenCalledTimes(4);
    expect(api.completeUpload).toHaveBeenCalledTimes(1);
  });

  it('re-reads the server after a lost reply and resumes without replaying committed bytes', async () => {
    const file = new File(['0123456789'], 'backup.zip');
    api.get.mockResolvedValueOnce(checkpoint(0, 0)).mockResolvedValueOnce(checkpoint(4, 1));
    api.uploadPart
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce(checkpoint(8, 2))
      .mockResolvedValueOnce(checkpoint(10, 3));
    api.completeUpload.mockResolvedValue(checkpoint(10, 3, { status: 'queued' }));
    const controller = new AbortController();
    await expect(
      uploadTransferFile('space', 'job', file, controller.signal, jest.fn()),
    ).rejects.toThrow('lost response');
    await uploadTransferFile('space', 'job', file, controller.signal, jest.fn());
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.uploadPart.mock.calls.map((call) => call[2])).toEqual([0, 1, 2]);
    expect(await read(api.uploadPart.mock.calls[1][3])).toBe('4567');
  });

  it('requires exact original filename and physical size before any new upload', async () => {
    api.get.mockResolvedValue(checkpoint(4, 1));
    await expect(
      uploadTransferFile(
        'space',
        'job',
        new File(['0123456789'], 'renamed.zip'),
        new AbortController().signal,
        jest.fn(),
      ),
    ).rejects.toThrow('fileMismatch');
    await expect(
      uploadTransferFile(
        'space',
        'job',
        new File(['short'], 'backup.zip'),
        new AbortController().signal,
        jest.fn(),
      ),
    ).rejects.toThrow('fileMismatch');
    expect(api.uploadPart).not.toHaveBeenCalled();
    expect(api.completeUpload).not.toHaveBeenCalled();
  });

  it('exact-size checkpoint still asks the server to complete and does not guess validation finished', async () => {
    api.get.mockResolvedValue(checkpoint(10, 3));
    api.completeUpload.mockResolvedValue(checkpoint(10, 3, { status: 'queued' }));
    await uploadTransferFile(
      'space',
      'job',
      new File(['0123456789'], 'backup.zip'),
      new AbortController().signal,
      jest.fn(),
    );
    expect(api.uploadPart).not.toHaveBeenCalled();
    expect(api.completeUpload).toHaveBeenCalledTimes(1);
  });

  it('does not complete an already-queued upload or continue after cancellation', async () => {
    api.get.mockResolvedValue(checkpoint(10, 3, { status: 'queued' }));
    await uploadTransferFile(
      'space',
      'job',
      new File(['0123456789'], 'backup.zip'),
      new AbortController().signal,
      jest.fn(),
    );
    expect(api.completeUpload).not.toHaveBeenCalled();
    api.get.mockResolvedValue(checkpoint(0, 0));
    const controller = new AbortController();
    controller.abort();
    await expect(
      uploadTransferFile(
        'space',
        'job',
        new File(['0123456789'], 'backup.zip'),
        controller.signal,
        jest.fn(),
      ),
    ).rejects.toThrow();
    expect(api.uploadPart).not.toHaveBeenCalled();
  });

  it('rejects a non-advancing checkpoint instead of looping or guessing the next part', async () => {
    api.get.mockResolvedValue(checkpoint(0, 0));
    api.uploadPart.mockResolvedValue(checkpoint(0, 0));
    await expect(
      uploadTransferFile(
        'space',
        'job',
        new File(['0123456789'], 'backup.zip'),
        new AbortController().signal,
        jest.fn(),
      ),
    ).rejects.toThrow('invalidCheckpoint');
    expect(api.uploadPart).toHaveBeenCalledTimes(1);
    expect(api.completeUpload).not.toHaveBeenCalled();
  });
});

describe('final Blob URL lifecycle', () => {
  it.each([false, true])('releases the URL and anchor, including click failure=%s', (fails) => {
    jest.useFakeTimers();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: jest.fn(() => 'blob:transfer'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: jest.fn() });
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      if (fails) throw new Error('blocked');
    });
    if (fails) expect(() => downloadTransferBlob(new Blob(['zip']), 'job')).toThrow('blocked');
    else downloadTransferBlob(new Blob(['zip']), 'job');
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    jest.runOnlyPendingTimers();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:transfer');
    expect(document.querySelector('a[download]')).toBeNull();
    click.mockRestore();
  });
});
