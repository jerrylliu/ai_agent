/**
 * auth/optional-auth.guard.spec.ts
 *
 * OptionalAuthGuard 单元测试
 * 覆盖：登录 token 有效 / 反 / tokenVersion 不匹配 / 匿名 token / 无身份 401
 */

// Mock config + typeorm 防止 import 触发 JWT_SECRET 检查
jest.mock('../fundamentals/config', () => ({
  config: { jwtSecret: 'test-jwt-secret' },
}));
jest.mock('@nestjs/typeorm', () => ({
  InjectRepository: () => () => {},
  getRepositoryToken: () => 'mockRepo',
}));

import { UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { OptionalAuthGuard } from './optional-auth.guard';

describe('OptionalAuthGuard', () => {
  function makeMockAuthService(
    overrides: {
      verifyToken?: any;
      getUserById?: any;
      verifyAnonymousToken?: any;
    } = {},
  ) {
    return {
      verifyToken: overrides.verifyToken ?? jest.fn(),
      getUserById: overrides.getUserById ?? jest.fn(),
      verifyAnonymousToken: overrides.verifyAnonymousToken ?? jest.fn(),
    } as any;
  }

  /**
   * 创建 mock ExecutionContext
   * 关键：getRequest() 始终返回同一对象引用，使 guard 的修改能被测试读到
   */
  function makeContext(
    auth?: string,
    extraHeaders: Record<string, string> = {},
  ): any {
    const headers: any = { ...extraHeaders };
    if (auth) headers.authorization = auth;
    const request: any = { headers };
    return {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
      // @Reflector 需要 handler / class 目标来读取 @PublicRoute 元数据
      getHandler: () => function handler() {},
      getClass: () => class Dummy {},
    };
  }

  /* ====================================================================
   * 无任何身份 → 401（不再回退 default）
   * ==================================================================*/
  it('无 Authorization 且无匿名 token 时应抛 401', async () => {
    const authService = makeMockAuthService();
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext();

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  /* ====================================================================
   * 无登录态 + 合法匿名 token → anonId
   * ==================================================================*/
  it('无登录态但匿名 token 合法时应使用 anonId', async () => {
    const authService = makeMockAuthService({
      verifyAnonymousToken: jest.fn().mockReturnValue('anon_abc'),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext(undefined, { 'x-anon-token': 'signed-anon' });
    const req = ctx.switchToHttp().getRequest();

    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.userId).toBe('anon_abc');
  });

  /* ====================================================================
   * 非法匿名 token → 401
   * ==================================================================*/
  it('匿名 token 非法时应抛 401', async () => {
    const authService = makeMockAuthService({
      verifyAnonymousToken: jest.fn().mockReturnValue(null),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext(undefined, { 'x-anon-token': 'bad' });

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  /* ====================================================================
   * 有 header 但格式不对 → 401
   * ==================================================================*/
  it('Authorization 格式错误且无匿名 token 时应抛 401', async () => {
    const authService = makeMockAuthService();
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('NotBearer token123');

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('Authorization 值为空字符串且无匿名 token 时应抛 401', async () => {
    const authService = makeMockAuthService();
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('');

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  /* ====================================================================
   * Token 验证失败 → 401
   * ==================================================================*/
  it('verifyToken 返回 null 且无匿名 token 时应抛 401', async () => {
    const authService = makeMockAuthService({
      verifyToken: jest.fn().mockReturnValue(null),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('Bearer invalid');

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  /* ====================================================================
   * 有效 token + 有效 user → 设置 userId
   * ==================================================================*/
  it('token 有效且 tokenVersion 匹配时应设置 userId', async () => {
    const authService = makeMockAuthService({
      verifyToken: jest.fn().mockReturnValue({ sub: 'u1', tokenVersion: 1 }),
      getUserById: jest.fn().mockResolvedValue({ tokenVersion: 1 }),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('Bearer valid-jwt');
    const req = ctx.switchToHttp().getRequest();

    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.userId).toBe('u1');
  });

  /* ====================================================================
   * tokenVersion 不匹配 → 无匿名身份则 401
   * ==================================================================*/
  it('tokenVersion 不匹配且无匿名 token 时应抛 401', async () => {
    const authService = makeMockAuthService({
      verifyToken: jest.fn().mockReturnValue({ sub: 'u1', tokenVersion: 1 }),
      getUserById: jest.fn().mockResolvedValue({ tokenVersion: 2 }),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('Bearer old-jwt');

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('tokenVersion 不匹配但有合法匿名 token 时应降级为 anonId', async () => {
    const authService = makeMockAuthService({
      verifyToken: jest.fn().mockReturnValue({ sub: 'u1', tokenVersion: 1 }),
      getUserById: jest.fn().mockResolvedValue({ tokenVersion: 2 }),
      verifyAnonymousToken: jest.fn().mockReturnValue('anon_xyz'),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('Bearer old-jwt', {
      'x-anon-token': 'signed-anon',
    });
    const req = ctx.switchToHttp().getRequest();

    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.userId).toBe('anon_xyz');
  });

  /* ====================================================================
   * user 不存在 → 放行，但 userId 设为 decoded.sub（现有行为）
   * ==================================================================*/
  it('getUserById 返回 null 时 userId 设为 decoded.sub', async () => {
    const authService = makeMockAuthService({
      verifyToken: jest.fn().mockReturnValue({ sub: 'ghost', tokenVersion: 0 }),
      getUserById: jest.fn().mockResolvedValue(null),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('Bearer ghost-jwt');
    const req = ctx.switchToHttp().getRequest();

    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    // 现有行为：user 为 null 时跳过 tokenVersion 检查，直接设为 decoded.sub
    expect(req.userId).toBe('ghost');
  });

  /* ====================================================================
   * 无 tokenVersion 字段 → 兼容
   * ==================================================================*/
  it('token 无 tokenVersion 字段且 user 无该字段时应放行', async () => {
    const authService = makeMockAuthService({
      verifyToken: jest.fn().mockReturnValue({ sub: 'u2' }),
      getUserById: jest.fn().mockResolvedValue({}),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('Bearer legacy-jwt');
    const req = ctx.switchToHttp().getRequest();

    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.userId).toBe('u2');
  });

  /* ====================================================================
   * 匿名身份：无登录态时使用 X-Anon-Token
   * ==================================================================*/
  it('无登录态但匿名 token 合法时应使用 anonId', async () => {
    const authService = makeMockAuthService({
      verifyAnonymousToken: jest.fn().mockReturnValue('anon_abc'),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext(undefined, { 'x-anon-token': 'signed-anon' });
    const req = ctx.switchToHttp().getRequest();

    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.userId).toBe('anon_abc');
    expect(authService.verifyAnonymousToken).toHaveBeenCalledWith(
      'signed-anon',
    );
  });

  it('匿名 token 非法时应抛 401（不再回退 default）', async () => {
    const authService = makeMockAuthService({
      verifyAnonymousToken: jest.fn().mockReturnValue(null),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext(undefined, { 'x-anon-token': 'bad' });

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('登录态失效但匿名 token 合法时应降级为 anonId', async () => {
    const authService = makeMockAuthService({
      verifyToken: jest.fn().mockReturnValue({ sub: 'u1', tokenVersion: 1 }),
      getUserById: jest.fn().mockResolvedValue({ tokenVersion: 2 }),
      verifyAnonymousToken: jest.fn().mockReturnValue('anon_fallback'),
    });
    const guard = new OptionalAuthGuard(authService, new Reflector());
    const ctx = makeContext('Bearer old-jwt', {
      'x-anon-token': 'signed-anon',
    });
    const req = ctx.switchToHttp().getRequest();

    const result = await guard.canActivate(ctx);
    expect(result).toBe(true);
    expect(req.userId).toBe('anon_fallback');
  });

  /* ====================================================================
   * @PublicRoute（文档下载/预览、SSE 事件流）：无法携带请求头，
   * 身份解析不到时放行，由处理函数用 URL/query 凭证自证
   * ==================================================================*/
  describe('公开路由', () => {
    const publicReflector = {
      getAllAndOverride: () => true,
    } as unknown as Reflector;

    it('无任何身份时放行且不设置 userId', async () => {
      const authService = makeMockAuthService();
      const guard = new OptionalAuthGuard(authService, publicReflector);
      const ctx = makeContext();
      const req = ctx.switchToHttp().getRequest();

      const result = await guard.canActivate(ctx);
      expect(result).toBe(true);
      expect(req.userId).toBeUndefined();
    });

    it('身份可解析时仍附加 userId（保留请求头回退路径）', async () => {
      const authService = makeMockAuthService({
        verifyAnonymousToken: jest.fn().mockReturnValue('anon_pub'),
      });
      const guard = new OptionalAuthGuard(authService, publicReflector);
      const ctx = makeContext(undefined, { 'x-anon-token': 'signed-anon' });
      const req = ctx.switchToHttp().getRequest();

      const result = await guard.canActivate(ctx);
      expect(result).toBe(true);
      expect(req.userId).toBe('anon_pub');
    });
  });
});
