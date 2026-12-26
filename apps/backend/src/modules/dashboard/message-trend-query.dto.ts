import { Transform } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import {
  MESSAGE_TREND_MAX_OFFSET,
  MESSAGE_TREND_WINDOWS,
  type MessageTrendWindow,
} from '@agent-chamber/shared';

export class MessageTrendQueryDto {
  @ApiPropertyOptional({ enum: [...MESSAGE_TREND_WINDOWS], default: '7d' })
  @IsOptional()
  @IsIn(MESSAGE_TREND_WINDOWS)
  window?: MessageTrendWindow;

  // 只接受十进制整窗数；空串、指数和负数不可被 Number 转成一个有效窗口。
  @ApiPropertyOptional({ type: Number, minimum: 0, maximum: MESSAGE_TREND_MAX_OFFSET, default: 0 })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : NaN,
  )
  @IsInt()
  @Min(0)
  @Max(MESSAGE_TREND_MAX_OFFSET)
  offset?: number;
}
