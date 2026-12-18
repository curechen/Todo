import * as SecureStore from 'expo-secure-store';

import { newId } from '@/lib/ids';

const SESSION_KEY = 'todo.auth.session';
const DEVICE_ID_KEY = 'todo.device.id';
const SERVER_URL_KEY = 'todo.sync.server_url';

/** 未配置时默认连本机开发服务（Android 模拟器用 10.0.2.2 访问宿主机 8080）。 */
const DEFAULT_SERVER_URL = process.env.EXPO_PUBLIC_SYNC_API_URL ?? 'http://10.0.2.2:8080';

/** 本地保存的登录会话；密码永不落盘，只存 token。 */
export interface AuthSession {
  userId: string;
  username: string;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
}

/** 读取 SecureStore 里的登录会话；没有或内容损坏时返回 null。 */
export async function readStoredSession(): Promise<AuthSession | null> {
  const raw = await SecureStore.getItemAsync(SESSION_KEY);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as AuthSession;
  } catch {
    return null;
  }
}

/** 把登录会话写入 SecureStore。 */
export async function writeStoredSession(session: AuthSession): Promise<void> {
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
}

/** 删除 SecureStore 里的登录会话。 */
export async function clearStoredSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_KEY);
}

/** 读取或首次生成设备 id（全局共用，登录请求与 HLC 都使用它）。 */
export async function getOrCreateDeviceId(): Promise<string> {
  const existing = await SecureStore.getItemAsync(DEVICE_ID_KEY);
  if (existing) return existing;

  const id = newId();
  await SecureStore.setItemAsync(DEVICE_ID_KEY, id);
  return id;
}

/** 读取同步服务地址；没配置过时返回默认地址。 */
export async function getServerUrl(): Promise<string> {
  const stored = await SecureStore.getItemAsync(SERVER_URL_KEY);
  return stored ?? DEFAULT_SERVER_URL;
}

/** 保存同步服务地址（去掉末尾斜杠，方便拼接路径）。 */
export async function saveServerUrl(url: string): Promise<void> {
  await SecureStore.setItemAsync(SERVER_URL_KEY, url.trim().replace(/\/+$/, ''));
}
