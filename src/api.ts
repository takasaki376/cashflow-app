const NETWORK_ERROR = '通信できませんでした。ログインが切れている可能性があります。ページを再読み込みしてください（入力内容は保持されます）。';
async function safeFetch(input: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch {
    throw new Error(NETWORK_ERROR);
  }
}
export async function apiGet<T>(path: string): Promise<T> {
  const res = await safeFetch(path, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { message?: string } | null;
    throw new Error(body?.message ?? `${path}: ${res.status}`);
  }
  return (await res.json()) as T;
}
export async function apiSend<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await safeFetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { message?: string } | null;
    throw new Error(body?.message ?? `${path}: ${res.status}`);
  }
  return (await res.json()) as T;
}
