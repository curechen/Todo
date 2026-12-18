import { getServerUrl } from './secure-storage';

/** HTTP 请求失败；status = 0 表示网络不可达。 */
export class ApiError extends Error {
  status: number;
  code: string;

  /** 创建带 HTTP 状态码 / 业务 code 的请求错误。 */
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  token?: string | null;
}

/**
 * 发起 JSON 请求并解析服务端统一的 `{ error: { code, message } }` 错误格式。
 * 服务地址每次从 SecureStore 读取，用户在登录页改地址后立即生效。
 */
export async function requestJson<T>(
  path: string,
  options: RequestOptions = {}
): Promise<T> {
  const baseUrl = await getServerUrl();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  let response: Response;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
  } catch {
    throw new ApiError(0, 'network_error', '无法连接服务器，请检查网络或服务器地址');
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(
      response.status,
      error?.code ?? 'http_error',
      error?.message ?? `请求失败（${response.status}）`
    );
  }

  return data as T;
}
