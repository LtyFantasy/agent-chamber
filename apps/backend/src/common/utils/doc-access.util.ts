/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Doc-ID 存在性隐私边界。
 * [代码职责] 使用调用方已有加载器与权限谓词，统一不可读文档的外部错误。
 * [权威文档]
 *   - Agent Chamber / docs/api-definition.md §16.19c；plans/security-batches-20261110.md §3。
 * [关键不变量]
 *   - 只归一父空间加载的明确不存在与 read=false；其它异常原样透传。
 *   - 读门先于原写门；可读无写仍403；不改变空间级接口、权限谓词或事务边界。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与调用方影响面
 *   □ 行为或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 已执行根因、风险匹配测试与验证
 * =============================================================================
 */
import { HttpException, NotFoundException } from '@nestjs/common';
import { ErrorCode } from '@agent-chamber/shared';
import type { DocSpace } from '../../database/entities/doc-space.entity';

/** Return a readable parent; callbacks reuse each caller's existing dependencies without DI. */
export async function requireReadableDocSpace(
  loadSpace: () => Promise<DocSpace | null>,
  canRead: (space: DocSpace) => Promise<boolean>,
): Promise<DocSpace> {
  let space: DocSpace | null;
  try {
    space = await loadSpace();
  } catch (error) {
    // Catch only the loader's exact missing-space contract; never mask DB/auth/write failures.
    if (error instanceof HttpException && error.getStatus() === 404) {
      const response = error.getResponse();
      if (
        typeof response === 'object' &&
        response !== null &&
        'code' in response &&
        response.code === ErrorCode.DOC_SPACE_NOT_FOUND
      ) {
        throw documentNotFound();
      }
    }
    throw error;
  }
  if (!space || !(await canRead(space))) throw documentNotFound();
  return space;
}

/** Keep the missing-document body identical to DocService.findById. */
function documentNotFound(): NotFoundException {
  return new NotFoundException({ message: 'Document not found', code: ErrorCode.DOC_NOT_FOUND });
}
