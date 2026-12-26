import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { TopicConfigDto } from './topic-config.dto';

describe('TopicConfigDto', () => {
  it('should reject invalid invitedAgentIds', async () => {
    const dto = new TopicConfigDto();
    dto.invitedAgentIds = ['not-a-uuid'];

    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'invitedAgentIds' && e.constraints?.isUuid)).toBe(true);
  });

  it.each([{}, { kind: 'normal' }])('仅接受普通话题 %j', async (input) => {
    expect(await validate(plainToInstance(TopicConfigDto, input))).toHaveLength(0);
  });

  it.each([
    ['kind', 'board'], ['kind', 'roundtable'], ['wakePolicy', 'mention'],
    ['wakePolicy', 'broadcast'], ['wakePolicy', 'unknown'],
    ...[0, 8, 1000, -1, 1.5, 1001, 'abc'].map((v) => ['maxRoundsWithoutHuman', v]),
  ])('拒绝已暂停或无效的 %s = %j', async (field, value) => {
    const errors = await validate(plainToInstance(TopicConfigDto, { [String(field)]: value }));
    expect(errors.map((e) => e.property)).toContain(field);
  });

  // ── attachmentTtl 校验矩阵（附件 TTL 批 v1.90.0-dev：白名单 1d/7d/30d/never） ──

  it('attachmentTtl 四档合法值通过', async () => {
    for (const v of ['1d', '7d', '30d', 'never']) {
      const dto = plainToInstance(TopicConfigDto, { attachmentTtl: v });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    }
  });

  it('attachmentTtl 非法值拒绝（大小写变体/未知档位/数字/空串）', async () => {
    for (const v of ['1D', 'forever', '0', 7, '', 'd7', 'never ']) {
      const dto = plainToInstance(TopicConfigDto, { attachmentTtl: v });
      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'attachmentTtl' && e.constraints?.isIn)).toBe(true);
    }
  });

  it('attachmentTtl 缺省不报错（可选项；上传时 service fail-closed 兜底 7d）', async () => {
    const dto = plainToInstance(TopicConfigDto, {});
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });
});
