import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from './auth.service.js';
import { logger } from '../fundamentals/logger';

/** 公开路由元数据键：命中时守卫只做"尽力附加身份"，不因缺少身份拒绝 */
export const IS_PUBLIC_ROUTE_KEY = 'isPublicRoute';

/**
 * 公开路由装饰器。
 *
 * 仅用于「以其它凭证自证身份」的接口：
 *   - 生成文档下载/预览：浏览器原生导航无法携带请求头，凭证是 URL 中的签名令牌；
 *   - /chat/events：EventSource 无法自定义请求头，凭证是 query 中的 token。
 * 守卫仍会尽力解析登录 / 匿名身份并写入 request.userId（供回退路径使用），
 * 但解析不到时放行，由路由处理函数自行校验并返回 404/401。
 */
export const PublicRoute = () => SetMetadata(IS_PUBLIC_ROUTE_KEY, true);

/** 从 Authorization header 提取 Bearer Token */
function extractBearerToken(authHeader: string): string | null {
  const parts = authHeader.split(' ');
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
    return parts[1];
  }
  return null;
}

/**
 * 可选认证守卫
 *
 * 与 AuthGuard 的区别：
 * - AuthGuard：必须有登录 token，否则抛 401
 * - OptionalAuthGuard：无登录 token 时接受服务端签发的匿名身份，两者皆无则抛 401
 *
 * 身份优先级：
 *   1. 合法登录 token → 真实 userId（并校验 tokenVersion）
 *   2. 合法匿名 token（X-Anon-Token）→ 服务端签发的 anonId
 *   3. 都没有 → 401（不再回退 'default'）
 *
 * 例外：标注 @PublicRoute() 的接口（文档下载/预览、SSE 事件流）无法携带请求头，
 * 身份解析不到时放行，由处理函数用 URL/query 中的凭证自证。
 *
 * 为什么不再回退 'default'：所有未登录用户共享同一个 userId 会让会话/记忆/文档
 * 互相可见，构成跨用户越权。'default' 回退仅作为过渡期兼容存在，历史数据由
 * scripts/migrate-default-user.ts 一次性迁移后即可删除。
 */
@Injectable()
export class OptionalAuthGuard implements CanActivate {
  constructor(
    private readonly authService: AuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const isPublicRoute = this.reflector.getAllAndOverride<boolean>(
      IS_PUBLIC_ROUTE_KEY,
      [context.getHandler(), context.getClass()],
    );

    const userId = await this.tryResolveUserId(request);

    if (isPublicRoute) {
      // 自证接口：能解析出身份就附加（保留请求头回退路径），解析不到交给处理函数
      if (userId) request.userId = userId;
      return true;
    }

    if (!userId) {
      throw new UnauthorizedException('缺少有效身份凭证');
    }
    request.userId = userId;
    return true;
  }

  /**
   * 解析请求身份（登录 token 优先，其次匿名 token）。
   * @returns userId；无任何有效身份时返回 null（由调用方决定放行还是 401）
   */
  private async tryResolveUserId(request: any): Promise<string | null> {
    const authHeader = request.headers['authorization'];

    if (authHeader) {
      const token = extractBearerToken(authHeader);
      if (token) {
        const decoded = this.authService.verifyToken(token);
        if (decoded) {
          // 检查 tokenVersion，确保密码修改后旧 Token 失效
          let tokenValid = true;
          try {
            const user = await this.authService.getUserById(decoded.sub);
            if (user) {
              const currentVersion = user.tokenVersion ?? 0;
              const tokenVersion = decoded.tokenVersion ?? 0;
              if (tokenVersion !== currentVersion) {
                logger.warn('token 已失效（tokenVersion 不匹配）', {
                  module: 'OptionalAuthGuard',
                  sub: decoded.sub,
                });
                tokenValid = false;
              }
            }
          } catch {
            // 查询用户失败按登录态无效处理，继续尝试匿名身份
            tokenValid = false;
          }

          if (tokenValid) {
            const userId = String(decoded.sub);
            logger.debug('已登录用户', {
              module: 'OptionalAuthGuard',
              userId,
              sub: decoded.sub,
            });
            return userId;
          }
        } else {
          logger.warn('token 验证失败', { module: 'OptionalAuthGuard' });
        }
      } else {
        logger.warn('Authorization header 格式错误', {
          module: 'OptionalAuthGuard',
        });
      }
    } else {
      logger.debug('无 Authorization header', {
        module: 'OptionalAuthGuard',
        path: request.url,
      });
    }

    return this.resolveAnonymousUserId(request);
  }

  /**
   * 未登录 / 登录态失效时的身份解析。
   *
   * 只接受客户端携带的匿名 token（服务端签发，无法伪造）；
   * 缺失或非法返回 null，由 canActivate 决定 401 还是放行（@PublicRoute）。
   * 未升级的旧客户端需先调用 GET /auth/anonymous-token 获取身份。
   */
  private resolveAnonymousUserId(request: any): string | null {
    const anonHeader = request.headers['x-anon-token'];
    if (typeof anonHeader === 'string' && anonHeader) {
      const anonId = this.authService.verifyAnonymousToken(anonHeader);
      if (anonId) return anonId;
      logger.warn('匿名身份 token 无效', {
        module: 'OptionalAuthGuard',
      });
    }
    return null;
  }
}
