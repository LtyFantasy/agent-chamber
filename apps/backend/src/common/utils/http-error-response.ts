import type { Response } from 'express';

/**
 * Only failures may terminate a committed response. A successful SSE stream
 * normally has headersSent=true and must continue receiving its events.
 * A truncated download must not end with a successful chunked EOF.
 */
export function canSendHttpError(response: Response): boolean {
  if (response.destroyed || response.closed || response.writableEnded) return false;
  if (!response.headersSent) return true;
  response.destroy();
  return false;
}
