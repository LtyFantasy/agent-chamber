/** AGENT-CODE-HOOK | docs/frontend/i18n.md · Web Next
 * Filters and rows share labels. Keep the API values in URLs, form values and raw audit data.
 * Older records can contain arbitrary types. Preserve any value we do not recognize.
 */
import { AUDIT_ENTITY_TYPES, AuditAction } from '@agent-chamber/shared';
import { uiText } from '../i18n/format';

export const visibleAuditTypes = AUDIT_ENTITY_TYPES.filter(
  (type) => type !== 'roundtable_request' && type !== 'roundtable_seat',
);

const actions = new Map(
  Object.values(AuditAction).map((action) => [String(action), action] as const),
);
const types = new Map(
  ([...visibleAuditTypes, 'task_description', 'task_report'] as const).map(
    (type) => [String(type), type] as const,
  ),
);

export function auditActionLabel(value: string): string {
  const action = actions.get(value);
  return action ? uiText(`auditAction.${action}`) : value;
}

export function auditEntityLabel(value: string): string {
  const type = types.get(value);
  return type ? uiText(`auditEntity.${type}`) : value;
}
