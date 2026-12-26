import { AllExceptionsFilter } from './all-exceptions.filter';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
  ConflictException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  UnsupportedMediaTypeException,
  Logger,
} from '@nestjs/common';
import { ErrorCode } from '@agent-chamber/shared';
import { ArgumentsHost } from '@nestjs/common';
import { QueryFailedError, EntityNotFoundError } from 'typeorm';

describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;
  let mockResponse: { status: jest.Mock; json: jest.Mock };
  let mockRequest: { method: string; url: string; headers: Record<string, string> };
  let mockHost: unknown;

  beforeEach(() => {
    filter = new AllExceptionsFilter();
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    mockRequest = {
      method: 'GET',
      url: '/test',
      headers: {},
    };
    mockHost = {
      switchToHttp: () => ({
        getResponse: () => mockResponse,
        getRequest: () => mockRequest,
      }),
    };
  });

  it('should use custom code from exception response when provided', () => {
    const exception = new BadRequestException({
      message: 'List is not empty',
      code: ErrorCode.LIST_NOT_EMPTY,
    });

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.LIST_NOT_EMPTY,
        message: 'List is not empty',
      }),
    );
  });

  it('should fallback to status-based code when no custom code provided', () => {
    const exception = new NotFoundException('Resource not found');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.NOT_FOUND,
        message: 'Resource not found',
      }),
    );
  });

  it('should extract message from object response correctly', () => {
    const exception = new BadRequestException({
      message: 'Topic is closed',
      code: ErrorCode.TOPIC_CLOSED,
    });

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Topic is closed',
      }),
    );
  });

  it('should handle string response (backward compatible)', () => {
    const exception = new UnauthorizedException('Token expired');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.UNAUTHORIZED,
        message: 'Token expired',
      }),
    );
  });

  it('should handle validation errors with array messages', () => {
    const exception = new BadRequestException({
      message: ['email must be an email', 'password is too short'],
      error: 'Bad Request',
    });

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    // 多条违规聚合到顶层 message（分号分隔），完整数组保留在 data.errors
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.BAD_REQUEST,
        message: 'email must be an email; password is too short',
        data: { errors: ['email must be an email', 'password is too short'] },
      }),
    );
  });

  it('should keep single validation error message without separator', () => {
    const exception = new BadRequestException({
      message: ['title should not be empty'],
      error: 'Bad Request',
    });

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.BAD_REQUEST,
        message: 'title should not be empty',
        data: { errors: ['title should not be empty'] },
      }),
    );
  });

  it('should include timestamp and requestId in response', () => {
    const exception = new BadRequestException('Bad request');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    const response = mockResponse.json.mock.calls[0][0];
    expect(response.timestamp).toBeDefined();
    expect(new Date(response.timestamp).getTime()).not.toBeNaN();
    expect(response.requestId).toBeDefined();
  });

  it('should map TypeORM EntityNotFoundError to 404 NOT_FOUND', () => {
    const exception = new EntityNotFoundError('User', 'user-1');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.NOT_FOUND,
        message: 'Resource not found',
      }),
    );
  });

  it('should map PostgreSQL UUID syntax error to 400 VALIDATION_ERROR', () => {
    const exception = new QueryFailedError(
      'SELECT',
      [],
      new Error('invalid input syntax for type uuid: "xyz"'),
    );

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid UUID format',
      }),
    );
  });

  // SQLSTATE 显式码表（检索中文根治批次 1-b，security ②）：输入类码 → 400
  it.each(['22021', '42601', '54001'])(
    'should map SQLSTATE %s to 400 VALIDATION_ERROR（固定文案不回显用户输入）',
    (sqlstate) => {
      const driverError = new Error('some driver message with user input echo');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (driverError as any).code = sqlstate;
      const exception = new QueryFailedError('SELECT', [], driverError);

      filter.catch(exception, mockHost as unknown as ArgumentsHost);

      expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Invalid query input',
        }),
      );
    },
  );

  // 明文不映射（服务端缺陷语义，500 留 stack）：22012 / 22023 / 22P02（9082464c 家族）
  it.each(['22012', '22023', '22P02'])(
    'should NOT map SQLSTATE %s（保持 500 INTERNAL_ERROR，服务端缺陷不伪装成用户错误）',
    (sqlstate) => {
      const driverError = new Error('server-side defect');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (driverError as any).code = sqlstate;
      const exception = new QueryFailedError('SELECT', [], driverError);

      filter.catch(exception, mockHost as unknown as ArgumentsHost);

      expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: ErrorCode.INTERNAL_ERROR }),
      );
    },
  );

  it('should map PostgreSQL foreign key violation to 400 VALIDATION_ERROR', () => {
    const exception = new QueryFailedError(
      'INSERT',
      [],
      new Error('insert or update on table "tasks" violates foreign key constraint "fk_list_id"'),
    );

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid reference',
      }),
    );
  });

  it('should map PostgreSQL foreign key missing reference to 404 NOT_FOUND', () => {
    const driverError = new Error(
      'insert or update on table "tasks" violates foreign key constraint "fk_list_id"',
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (driverError as any).detail =
      'Key (list_id)=(00000000-0000-0000-0000-000000000000) is not present in table "board_lists".';
    const exception = new QueryFailedError('INSERT', [], driverError);

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.NOT_FOUND,
        message: 'Referenced resource not found',
      }),
    );
  });

  it('should map PostgreSQL unique constraint violation to 409 CONFLICT', () => {
    const exception = new QueryFailedError(
      'INSERT',
      [],
      new Error('duplicate key value violates unique constraint "users_email_key"'),
    );

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.RESOURCE_CONFLICT,
        message: 'Resource conflict',
      }),
    );
  });

  it('should map 409 CONFLICT to RESOURCE_CONFLICT when no custom code', () => {
    // 核心修复：HTTP 409 无自定义 code 时映射到 RESOURCE_CONFLICT 而非 BAD_REQUEST
    const exception = new ConflictException('Resource already exists');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.RESOURCE_CONFLICT,
        message: 'Resource already exists',
      }),
    );
  });

  it('should map 400 to BAD_REQUEST when no custom code', () => {
    const exception = new BadRequestException('Invalid input');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.BAD_REQUEST,
        message: 'Invalid input',
      }),
    );
  });

  it('should map 404 to NOT_FOUND when no custom code', () => {
    const exception = new NotFoundException('Missing');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.NOT_FOUND,
        message: 'Missing',
      }),
    );
  });

  it('should map 429 to RATE_LIMITED when no custom code', () => {
    const exception = new HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS);

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.RATE_LIMITED,
        message: 'Too many requests',
      }),
    );
  });

  it('should map 415 to UNSUPPORTED_MEDIA_TYPE when no custom code', () => {
    // JSON charset 拒绝的兜底路径：归一中间件自带 code，但其它来源的 415 也必须
    // 落到 415 业务码，而不是 INTERNAL_ERROR
    const exception = new UnsupportedMediaTypeException('Unsupported charset');

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.UNSUPPORTED_MEDIA_TYPE);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.UNSUPPORTED_MEDIA_TYPE,
        message: 'Unsupported charset',
      }),
    );
  });

  // ─── 日志降噪（P2 批次 A4）─────────────────────────────────
  describe('logging level by status', () => {
    let warnSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('4xx 走 warn 且不带 stack（避免 driverError.detail 回显用户输入）', () => {
      const exception = new BadRequestException('Invalid input');

      filter.catch(exception, mockHost as unknown as ArgumentsHost);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      // warn 仅单参（消息），不传 stack
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('400'));
      expect(warnSpy.mock.calls[0]).toHaveLength(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('映射为 4xx 的 QueryFailedError 也走 warn 无 stack', () => {
      const exception = new QueryFailedError(
        'SELECT',
        [],
        new Error('invalid input syntax for type uuid: "xyz"'),
      );

      filter.catch(exception, mockHost as unknown as ArgumentsHost);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]).toHaveLength(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('5xx 走 error 且带 stack', () => {
      const exception = new InternalServerErrorException('Boom');

      filter.catch(exception, mockHost as unknown as ArgumentsHost);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('500'), expect.any(String));
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('未知异常（默认 500）走 error 带 stack', () => {
      const exception = new Error('unexpected');

      filter.catch(exception, mockHost as unknown as ArgumentsHost);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('500'), expect.any(String));
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('failures after streaming starts', () => {
    afterEach(() => jest.restoreAllMocks());

    it.each([
      { headersSent: true, destroyed: true },
      { destroyed: true },
      { closed: true },
      { headersSent: true, writableEnded: true },
      { writableEnded: true },
    ])('never writes or closes twice for %j', (state) => {
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const destroy = jest.fn();
      Object.assign(mockResponse, state, { destroy });
      mockRequest.url = '/download?token=private-key';
      filter.catch(new Error('source failed'), mockHost as unknown as ArgumentsHost);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain('token=[redacted]');
      expect(log.mock.calls[0][0]).not.toContain('private-key');
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
    });

    it('aborts an open partial response without appending a JSON envelope', () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const destroy = jest.fn();
      Object.assign(mockResponse, { headersSent: true, destroy });
      filter.catch(new Error('partial response'), mockHost as unknown as ArgumentsHost);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
    });
  });

  // ─── URL 脱敏（P2 批 2 / plan §②.7）────────────────────────
  describe('query redaction', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => jest.restoreAllMocks());

    it('4xx 日志行：?token= 的值被脱敏（能力凭证不进日志）', () => {
      mockRequest.url = '/api/v1/public/attachments/abc/content?token=eyJhbGciOi.abc.def';
      const exception = new UnauthorizedException({
        message: 'Signed URL token is invalid',
        code: ErrorCode.ATTACHMENT_SIGNATURE_INVALID,
      });

      filter.catch(exception, mockHost as unknown as ArgumentsHost);

      const line = warnSpy.mock.calls[0][0] as string;
      expect(line).toContain('GET /api/v1/public/attachments/abc/content?token=[redacted] 401');
      expect(line).not.toContain('eyJhbGciOi');
    });

    it('数组形态 ?token=a&token=b 与其它敏感键同样被脱敏', () => {
      mockRequest.url = '/x?token=a&token=b&api_key=secret&page=1';
      filter.catch(new BadRequestException('bad'), mockHost as unknown as ArgumentsHost);

      const line = warnSpy.mock.calls[0][0] as string;
      expect(line).toContain('/x?token=[redacted]&token=[redacted]&api_key=[redacted]&page=1 400');
      expect(line).not.toContain('token=a');
      expect(line).not.toContain('secret');
    });

    it('非敏感 query 原样保留（脱敏不破坏常规日志可读性）', () => {
      mockRequest.url = '/api/v1/attachments/mine?page=2&pageSize=20';
      filter.catch(new NotFoundException('nope'), mockHost as unknown as ArgumentsHost);

      expect(warnSpy.mock.calls[0][0]).toContain(
        'GET /api/v1/attachments/mine?page=2&pageSize=20 404',
      );
    });
  });
});
