import { jwtVerify } from 'jose';
import { NextResponse, type NextRequest } from 'next/server';

/**
 * Next.js 中间件 - 认证和路由控制
 */
export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const method = request.method;

  // Debug 端点：生产环境直接返回 404
  if (pathname.startsWith('/api/debug/')) {
    if (process.env.NODE_ENV !== 'development') {
      return NextResponse.json({ success: false, error: 'Not Found' }, { status: 404 });
    }
  }

  // CSRF 保护：排除 /api/auth/、/api/external/、/api/debug/（Chrome 插件采集和调试接口）
  if (pathname.startsWith('/api/') && !pathname.startsWith('/api/auth/') && !pathname.startsWith('/api/external/') && !pathname.startsWith('/api/debug/') && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const origin = request.headers.get('origin');
    const referer = request.headers.get('referer');
    const host = request.headers.get('host'); // 请求目标主机

    if (origin) {
      // 检查 Origin 与 Host 是否一致（同源校验）
      try {
        const originHost = new URL(origin).host;
        if (originHost !== host) {
          console.warn(`[CSRF] Origin mismatch: origin=${originHost}, host=${host}`);
          return NextResponse.json({ success: false, error: 'CSRF 验证失败', code: 'CSRF_INVALID' }, { status: 403 });
        }
      } catch {
        // Origin 解析失败（格式非法）
        return NextResponse.json({ success: false, error: 'CSRF 验证失败', code: 'CSRF_INVALID' }, { status: 403 });
      }
    } else if (referer) {
      // Fallback：部分浏览器不发送 Origin，使用 Referer
      try {
        const refererHost = new URL(referer).host;
        if (refererHost !== host) {
          console.warn(`[CSRF] Referer mismatch: referer=${refererHost}, host=${host}`);
          return NextResponse.json({ success: false, error: 'CSRF 验证失败', code: 'CSRF_INVALID' }, { status: 403 });
        }
      } catch {
        return NextResponse.json({ success: false, error: 'CSRF 验证失败', code: 'CSRF_INVALID' }, { status: 403 });
      }
    }
    // 如果既没有 Origin 也没有 Referer，且无 Cookie（未认证），则放行
    // 有 Cookie 但没有 Origin/Referer 的请求（如原生 app、curl），信任 Cookie 认证
  }

  const publicPaths = ['/login', '/register', '/api/auth/', '/api/health'];
  if (process.env.NODE_ENV === 'development') publicPaths.push('/api/debug/');

  // 同步调度 tick：由宿主机 cron / k8s CronJob 调用，无法携带登录 cookie。
  // 鉴权在路由内部完成（x-sync-token === SYNC_TICK_TOKEN，timing-safe 比较），
  // 因此这里放行，避免外部定时任务被 middleware 401 挡住。
  if (pathname === '/api/sync/tick') {
    return NextResponse.next();
  }

  const isPublicPath = publicPaths.some(p => pathname === p || pathname.startsWith(p));
  const authToken = request.cookies.get('auth-token')?.value;

  if (isPublicPath) {
    if (authToken && (pathname === '/login' || pathname === '/register')) {
      // A stale cookie must not prevent a fresh login after a server/key change.
      const secret = process.env.NEXTAUTH_SECRET;
      if (!secret || (pathname === '/login' && request.nextUrl.searchParams.get('reauth') === '1')) {
        return NextResponse.next();
      }
      try {
        await jwtVerify(authToken, new TextEncoder().encode(secret), { algorithms: ['HS256'] });
        return NextResponse.redirect(new URL('/', request.url));
      } catch {
        return NextResponse.next();
      }
    }
    return NextResponse.next();
  }

  if (pathname.startsWith('/api/')) {
    if (pathname.startsWith('/api/auth/') || pathname.startsWith('/api/external/')) return NextResponse.next();
    if (!authToken) return NextResponse.json({ success: false, error: '未认证，请先登录', code: 'UNAUTHORIZED' }, { status: 401 });
    return NextResponse.next();
  }

  if (!authToken) {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('from', pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
