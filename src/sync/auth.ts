import { ApiError, requestJson } from './http';
import {
  clearStoredSession,
  getOrCreateDeviceId,
  readStoredSession,
  writeStoredSession,
  type AuthSession,
} from './secure-storage';

/** 服务端 /auth/* 返回的登录结果。 */
interface AuthResult {
  userId: string;
  username: string;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

/** 当前内存中的会话；未登录为 null。 */
let session: AuthSession | null = null;

/** 正在进行的刷新请求（单飞，避免 refresh token 重用触发服务端吊销全部会话）。 */
let refreshPromise: Promise<AuthSession | null> | null = null;

/** 从 SecureStore 恢复会话到内存；应用启动时调用一次。 */
export async function restoreAuthSession(): Promise<AuthSession | null> {
  session = await readStoredSession();
  return session;
}

/** 返回当前内存中的登录会话；未登录返回 null。 */
export function getAuthSession(): AuthSession | null {
  return session;
}

/** 把服务端的 AuthResult 转成带过期时间的本地会话并持久化。 */
async function persistAuthResult(result: AuthResult): Promise<AuthSession> {
  const next: AuthSession = {
    userId: result.userId,
    username: result.username,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    accessExpiresAt: Date.now() + result.expiresIn * 1000,
  };
  session = next;
  await writeStoredSession(next);
  return next;
}

/** 登录：带 deviceId，服务端会同时登记当前设备。 */
export async function signIn(username: string, password: string): Promise<AuthSession> {
  const deviceId = await getOrCreateDeviceId();
  const result = await requestJson<AuthResult>('/auth/login', {
    method: 'POST',
    body: { username, password, deviceId, deviceName: 'Android' },
  });
  return persistAuthResult(result);
}

/** 注册：成功后服务端直接返回 token，随后走与登录相同的账户库初始化。 */
export async function signUp(
  username: string,
  password: string,
  email?: string
): Promise<AuthSession> {
  const body = email ? { username, password, email } : { username, password };
  const result = await requestJson<AuthResult>('/auth/register', { method: 'POST', body });
  return persistAuthResult(result);
}

/** 退出登录：先清本地会话，再尽力通知服务端吊销 refresh token（失败不阻塞）。 */
export async function signOut(): Promise<void> {
  const current = session;
  session = null;
  await clearStoredSession();

  if (!current) return;
  try {
    await requestJson<void>('/auth/logout', {
      method: 'POST',
      body: { refreshToken: current.refreshToken },
    });
  } catch {
    // 服务端不可达时仍完成本地退出。
  }
}

/** 清空本地会话（refresh token 已失效时使用）。 */
export async function clearAuthSession(): Promise<void> {
  session = null;
  await clearStoredSession();
}

/** 刷新 access token；并发调用共享同一个刷新请求。 */
export function refreshAuthSession(): Promise<AuthSession | null> {
  if (!session) return Promise.resolve(null);

  if (!refreshPromise) {
    refreshPromise = doRefresh(session.refreshToken).finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

/** 执行一次 refresh；遇到 401 说明 refresh 已失效，清掉本地会话。 */
async function doRefresh(refreshToken: string): Promise<AuthSession> {
  try {
    const result = await requestJson<AuthResult>('/auth/refresh', {
      method: 'POST',
      body: { refreshToken },
    });
    return persistAuthResult(result);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await clearAuthSession();
    }
    throw error;
  }
}

/** 取当前可用的 access token；距过期不足 30 秒时先刷新。 */
export async function getValidAccessToken(): Promise<string> {
  const current = session;
  if (!current) throw new ApiError(401, 'not_signed_in', '请先登录');

  if (Date.now() < current.accessExpiresAt - 30_000) {
    return current.accessToken;
  }

  const refreshed = await refreshAuthSession();
  if (!refreshed) throw new ApiError(401, 'not_signed_in', '登录已过期，请重新登录');
  return refreshed.accessToken;
}
