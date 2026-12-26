/**
 * PATCH /boards/:id/description DTO 条件校验（格式层）
 *
 * 覆盖：full 模式强制 hash、match 模式强制 oldString+newString、null 不放行、
 * 长度上限、full+match 同时出现的类级 XOR 守卫；BoardService 保留同语义 400 作为
 * 纵深防御（此处验证 DTO 格式层，service 守卫另测）。
 */
import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BOARD_DESCRIPTION_MAX_LENGTH } from '@agent-chamber/shared';
import { PatchBoardDescriptionDto } from './patch-board-description.dto';

const HASH = 'a'.repeat(64);

async function errorsOf(raw: Record<string, unknown>) {
  return validate(plainToInstance(PatchBoardDescriptionDto, raw));
}

describe('PatchBoardDescriptionDto', () => {
  it('full 模式：description + expectedDescriptionHash → 合法', async () => {
    expect(
      await errorsOf({ description: '## legend', expectedDescriptionHash: HASH }),
    ).toHaveLength(0);
  });

  it('full 模式：缺 expectedDescriptionHash → 非法', async () => {
    const errors = await errorsOf({ description: '## legend' });
    expect(errors.some((e) => e.property === 'expectedDescriptionHash')).toBe(true);
  });

  it('match 模式：oldString + newString，hash 可省 → 合法', async () => {
    expect(await errorsOf({ oldString: 'old', newString: 'new' })).toHaveLength(0);
  });

  it('match 模式：缺 newString → 非法', async () => {
    const errors = await errorsOf({ oldString: 'old' });
    expect(errors.some((e) => e.property === 'newString')).toBe(true);
  });

  it('match 模式：空 oldString → 非法', async () => {
    const errors = await errorsOf({ oldString: '', newString: 'new' });
    expect(errors.some((e) => e.property === 'oldString')).toBe(true);
  });

  it('description=null 不被 @IsOptional 放过 → 非法', async () => {
    const errors = await errorsOf({ description: null, expectedDescriptionHash: HASH });
    expect(errors.some((e) => e.property === 'description')).toBe(true);
  });

  it('full 与 match 字段同时出现 → 类级 XOR 守卫拒绝', async () => {
    const errors = await errorsOf({
      description: 'x',
      expectedDescriptionHash: HASH,
      oldString: 'a',
      newString: 'b',
    });
    expect(errors.some((e) => e.constraints?.patchBoardDescriptionMode !== undefined)).toBe(true);
  });

  it('description 超长 / newString 超长 → 非法', async () => {
    const tooLong = 'x'.repeat(BOARD_DESCRIPTION_MAX_LENGTH + 1);
    expect(
      (await errorsOf({ description: tooLong, expectedDescriptionHash: HASH })).some(
        (e) => e.property === 'description',
      ),
    ).toBe(true);
    expect(
      (await errorsOf({ oldString: 'x', newString: tooLong })).some(
        (e) => e.property === 'newString',
      ),
    ).toBe(true);
  });

  it('expectedDescriptionHash 超长 → 非法', async () => {
    const errors = await errorsOf({ description: 'x', expectedDescriptionHash: 'a'.repeat(65) });
    expect(errors.some((e) => e.property === 'expectedDescriptionHash')).toBe(true);
  });
});
