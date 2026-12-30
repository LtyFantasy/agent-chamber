/** RH-35 · Native addresses are lookup hints. An API key still determines the sender. */
import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, IntersectionType, PartialType } from '@nestjs/swagger';
import { interactiveHarnesses, type DiscoveryHarness } from '@agent-chamber/remote-protocol';
import { IsIn, IsString, IsUUID, Length, Matches, ValidateIf } from 'class-validator';

/** Visible in both MCP tools/list surfaces, including clients with no Skill installed. */
export const nativeSourceHint =
  'First read your own native session ID from the current shell (codex CODEX_THREAD_ID, ' +
  'kimi-desktop/kimi-web KIMI_CODE_SESSION_ID, deepseek-harness DSH_SESSION_ID, ' +
  'claude-code CLAUDE_CODE_SESSION_ID). Never guess from recent sessions.';

const nativeId = /^\P{Cc}+$/u;
const harnessDescription =
  'Sender harness on the paired device. For Kimi use the actual Desktop or Web installation.';
const endpointDescription =
  'Source device UUID from list_remote_sessions. Supply only to disambiguate a native ID on multiple devices.';
export const deliveryModes = ['if_idle', 'when_idle', 'immediate'] as const;

export class RemoteSource {
  @ApiProperty({ enum: [...interactiveHarnesses], description: harnessDescription })
  @IsIn(interactiveHarnesses)
  fromHarness!: DiscoveryHarness;

  @ApiProperty({ description: nativeSourceHint })
  @IsString()
  @Length(1, 256)
  @Matches(nativeId)
  fromNativeSessionId!: string;

  @ApiPropertyOptional({ description: endpointDescription })
  @ValidateIf((_, v) => v !== undefined)
  @IsUUID('4')
  fromEndpointId?: string;
}

/** Topic posts and replies may omit the entire address. A partial address is always rejected. */
export class OptionalRemoteSourceDto extends PartialType(RemoteSource, {
  skipNullProperties: false,
}) {}

export function nativeSource(dto: OptionalRemoteSourceDto): RemoteSource | undefined {
  const { fromHarness, fromNativeSessionId, fromEndpointId } = dto;
  if (
    fromHarness === undefined &&
    fromNativeSessionId === undefined &&
    fromEndpointId === undefined
  )
    return;
  if (!fromHarness || !fromNativeSessionId?.trim())
    throw new BadRequestException('Supply fromHarness and fromNativeSessionId together');
  return { fromHarness, fromNativeSessionId, fromEndpointId };
}

class SessionMessageBody {
  @ApiProperty({
    description:
      'Text to send. Direct text and its envelope must fit the native 16000 character limit.',
  })
  @IsString()
  @Matches(/\S/u)
  @Length(1, 16000)
  content!: string;

  @ApiPropertyOptional({
    enum: [...deliveryModes],
    description:
      'Direct defaults to when_idle. Topic replies default to silent. if_idle skips busy, immediate uses native busy rules.',
  })
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(deliveryModes)
  notifyMode?: (typeof deliveryModes)[number];

  @ApiPropertyOptional({
    description:
      'Unique request key. Reuse exactly the same request to check a direct delivery without resending.',
  })
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @Length(1, 64)
  @Matches(nativeId)
  clientRequestId?: string;
}

export class ReplyMessageDto extends IntersectionType(
  SessionMessageBody,
  OptionalRemoteSourceDto,
) {}

export class SendSessionMessageDto extends IntersectionType(SessionMessageBody, RemoteSource) {
  @ApiProperty({
    description:
      'Exact destination Chamber session UUID from list_remote_sessions, never a native ID.',
  })
  @IsUUID('4')
  toSessionId!: string;
}
