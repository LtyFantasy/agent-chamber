import { HttpException, NotFoundException } from '@nestjs/common';
import { ErrorCode } from '@agent-chamber/shared';
import type { DocSpace } from '../../database/entities/doc-space.entity';
import { requireReadableDocSpace } from './doc-access.util';

/** Only explicit parent absence and a negative read decision may conceal existence. */
describe('requireReadableDocSpace', () => {
  const space = { id: 'parent' } as DocSpace;
  const missing = { message: 'Document not found', code: ErrorCode.DOC_NOT_FOUND };
  it('returns the original readable parent without another loader call', async () => {
    const load = jest.fn().mockResolvedValue(space);
    const can = jest.fn().mockResolvedValue(true);
    await expect(requireReadableDocSpace(load, can)).resolves.toBe(space);
    expect(load).toHaveBeenCalledTimes(1);
    expect(can).toHaveBeenCalledWith(space);
  });
  it('conceals a missing parent without running a permission predicate', async () => {
    const can = jest.fn();
    await expect(requireReadableDocSpace(async () => null, can)).rejects.toMatchObject({
      response: missing,
    });
    expect(can).not.toHaveBeenCalled();
  });
  it('conceals the exact missing-space exception', async () => {
    await expect(
      requireReadableDocSpace(
        async () => {
          throw new NotFoundException({
            code: ErrorCode.DOC_SPACE_NOT_FOUND,
            message: 'DocSpace not found',
          });
        },
        async () => true,
      ),
    ).rejects.toMatchObject({ response: missing });
  });
  it('conceals read=false without inventing a write decision', async () => {
    await expect(
      requireReadableDocSpace(
        async () => space,
        async () => false,
      ),
    ).rejects.toMatchObject({ response: missing });
  });
  it.each([400, 401, 403, 409, 422, 500, 503])(
    'preserves loader HTTP %i even with the space code',
    async (status) => {
      const failure = new HttpException(
        { code: ErrorCode.DOC_SPACE_NOT_FOUND, message: 'upstream' },
        status,
      );
      await expect(
        requireReadableDocSpace(
          async () => {
            throw failure;
          },
          async () => true,
        ),
      ).rejects.toBe(failure);
    },
  );
  it.each([ErrorCode.NOT_FOUND, ErrorCode.DOC_NOT_FOUND, ErrorCode.ATTACHMENT_NOT_FOUND])(
    'preserves loader404 for another code %i',
    async (code) => {
      const failure = new NotFoundException({ code, message: 'other resource' });
      await expect(
        requireReadableDocSpace(
          async () => {
            throw failure;
          },
          async () => true,
        ),
      ).rejects.toBe(failure);
    },
  );
  it('preserves loader raw404 bodies and database errors', async () => {
    for (const failure of [new NotFoundException('raw'), new Error('database unavailable')]) {
      await expect(
        requireReadableDocSpace(
          async () => {
            throw failure;
          },
          async () => true,
        ),
      ).rejects.toBe(failure);
    }
  });
  it('does not catch permission failures, including an otherwise matching space404', async () => {
    for (const failure of [
      new NotFoundException({ code: ErrorCode.DOC_SPACE_NOT_FOUND }),
      new HttpException('denied', 403),
      new Error('permission database unavailable'),
    ]) {
      await expect(
        requireReadableDocSpace(
          async () => space,
          async () => {
            throw failure;
          },
        ),
      ).rejects.toBe(failure);
    }
  });
});
