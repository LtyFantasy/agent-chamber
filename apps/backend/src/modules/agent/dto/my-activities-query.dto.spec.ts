import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { MyActivitiesQueryDto, MY_ACTIVITIES_MAX_PAGE } from './my-activities-query.dto';

/**
 * page 硬上限回归（P1-5）：`GET /agents/me/activities` 的 fetchLimit =
 * page × pageSize 同时喂给三表 LIMIT，page 不封顶 = 只读请求可放大成三表各
 * LIMIT 亿级行。DTO 层必须 400 拒绝越界页码（service 层另有夹逼兜底，
 * 见 agent.service.spec.ts）。
 */
describe('MyActivitiesQueryDto', () => {
  it(`accepts page = ${MY_ACTIVITIES_MAX_PAGE} (upper boundary)`, async () => {
    const dto = plainToInstance(MyActivitiesQueryDto, { page: MY_ACTIVITIES_MAX_PAGE });

    expect(await validate(dto)).toHaveLength(0);
  });

  it(`rejects page = ${MY_ACTIVITIES_MAX_PAGE + 1} (over the ceiling → 400)`, async () => {
    const dto = plainToInstance(MyActivitiesQueryDto, { page: MY_ACTIVITIES_MAX_PAGE + 1 });

    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'page' && e.constraints?.max)).toBe(true);
  });

  it('rejects a pathologically large page (the amplification the ceiling prevents)', async () => {
    const dto = plainToInstance(MyActivitiesQueryDto, { page: 1000000, pageSize: 100 });

    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'page' && e.constraints?.max)).toBe(true);
  });

  it('rejects page = 0 (Min(1) unchanged)', async () => {
    const dto = plainToInstance(MyActivitiesQueryDto, { page: 0 });

    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'page' && e.constraints?.min)).toBe(true);
  });

  it('keeps pageSize / limit ceiling at 100 (no regression)', async () => {
    const pageSizeDto = plainToInstance(MyActivitiesQueryDto, { pageSize: 101 });
    const limitDto = plainToInstance(MyActivitiesQueryDto, { limit: 101 });

    expect(
      (await validate(pageSizeDto)).some(
        (e) => e.property === 'pageSize' && e.constraints?.max,
      ),
    ).toBe(true);
    expect(
      (await validate(limitDto)).some((e) => e.property === 'limit' && e.constraints?.max),
    ).toBe(true);
  });
});
