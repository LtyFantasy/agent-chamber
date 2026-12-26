'use client';

import { uiText } from '../../i18n/format';
import { useAuthenticatedRead, type AuthenticatedRead } from '../../lib/use-authenticated-read';

/** 关联实体被删除时保留详情浏览现场和返回入口。 */
export function useProfileRead<T>(read: AuthenticatedRead<T> | null, revision = 0) {
  return useAuthenticatedRead(read, revision, uiText('entities.removedOrUnavailable'));
}
