/**
 * 诊断日志（打到容器标准输出，`docker logs` 能看）：
 *   - 接口报错：4xx / 5xx 都打一行，带账号、浏览器、错误原因；
 *   - 手机端上报的存储错误（client-error）：带机型、浏览器、网络、存储空间等环境参数。
 * 一行一条，前缀方便 grep：[api] / [client-error]。测试时默认不打（测试里有大量预期内的 4xx）。
 */
import type { NextFunction, Request, Response } from 'express';

export const diagLog = { enabled: !process.env.VITEST };

/** 从 userAgent 认出常见的浏览器 / 内置浏览器和系统，日志里一眼能看出是不是华为、微信 */
export function uaTag(ua: string): string {
  const app =
    /MicroMessenger\/([\d.]+)/i.exec(ua)?.[0].replace('MicroMessenger', '微信') ??
    /HuaweiBrowser\/([\d.]+)/i.exec(ua)?.[0].replace('HuaweiBrowser', '华为浏览器') ??
    /(MQQBrowser|QQ|DingTalk|HeyTapBrowser|VivoBrowser|MiuiBrowser|Quark|UCBrowser|baiduboxapp|EdgA|Edg)\/([\d.]+)/i.exec(ua)?.[0] ??
    (/CriOS\/([\d.]+)/.exec(ua) || /Chrome\/([\d.]+)/.exec(ua))?.[0] ??
    (/Version\/[\d.]+.*Safari/.test(ua) ? 'Safari' : '其它浏览器');
  const os =
    /HarmonyOS|OpenHarmony/i.exec(ua)?.[0] ??
    /Android [\d.]+/.exec(ua)?.[0] ??
    /(?:iPhone )?OS ([\d_]+) like Mac/.exec(ua)?.[1]?.replace(/_/g, '.').replace(/^/, 'iOS ') ??
    (/Windows NT/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : '');
  // 安卓机型：Android 10; XXX-AL00 Build/... 里的型号
  const model = /Android [\d.]+; ([^;)]+?)(?: Build\/|\))/.exec(ua)?.[1]?.trim() ?? (/iPhone|iPad/.exec(ua)?.[0] ?? '');
  return [app, os, model].filter(Boolean).join(' / ');
}

const who = (req: Request) => (req.user ? `uid=${req.user.id}(${req.user.displayName})` : 'uid=-');

export function logLine(level: 'info' | 'warn' | 'error', prefix: string, fields: Record<string, unknown>) {
  if (!diagLog.enabled) return;
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  console[level === 'info' ? 'log' : level](`${new Date().toISOString()} [${prefix}] ${parts.join(' ')}`);
}

/**
 * 接口报错日志：响应码 ≥ 400 打一行。GET 的 401（没登录打开页面）太常见，不打。
 * 错误原因取响应体里的 error 字段。
 */
export function requestErrorLog(req: Request, res: Response, next: NextFunction) {
  const start = Date.now();
  let errMsg = '';
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.statusCode >= 400 && body && typeof body === 'object') {
      const b = body as { error?: unknown; code?: unknown };
      errMsg = [b.code, b.error].filter(Boolean).join(' ');
    }
    return json(body);
  };
  res.on('finish', () => {
    const st = res.statusCode;
    if (st < 400 || (st === 401 && req.method === 'GET')) return;
    const ua = req.get('user-agent') ?? '';
    logLine(st >= 500 ? 'error' : 'warn', 'api', {
      status: st, req: `${req.method} ${req.originalUrl.split('?')[0]}`, user: who(req), err: JSON.stringify(errMsg),
      ms: Date.now() - start, size: req.get('content-length'), ip: req.ip, browser: JSON.stringify(uaTag(ua)),
    });
  });
  next();
}

export { who as logWho };
