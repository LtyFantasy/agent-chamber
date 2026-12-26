/**
 * multer limits 错误 → 业务错误码映射（attachments 上传端点专用）
 *
 * 背景：@nestjs/platform-express transformException 把 multer LIMIT_FILE_SIZE
 * 转成 PayloadTooLargeException(413)，但 AllExceptionsFilter 的 HTTP status→code
 * 映射表没有 413 case——裸抛会落为 code=500 INTERNAL_ERROR（错误码说谎：
 * "你的文件太大"被伪报成"服务器挂了"，调用方重试风暴随之而来）。
 *
 * 本拦截器挂 FileInterceptor 外层（@UseInterceptors 声明序 = 执行序），
 * 只给无业务码的 413 补 12001，保留服务层的配额等错误。其他错误（LIMIT_FILE_COUNT/
 * LIMIT_PART_COUNT 等 400 系）原样透传——filter 的 400 映射（BAD_REQUEST）已正确。
 */
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Observable, catchError, throwError } from 'rxjs';
import { ErrorCode } from '@agent-chamber/shared';

@Injectable()
export class MulterLimitErrorInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((err: unknown) => {
        if (err instanceof PayloadTooLargeException) {
          const response = err.getResponse();
          if (typeof response === 'object' && 'code' in response) return throwError(() => err);
          return throwError(
            () =>
              new PayloadTooLargeException({
                message: err.message,
                code: ErrorCode.ATTACHMENT_TOO_LARGE,
              }),
          );
        }
        return throwError(() => err);
      }),
    );
  }
}
