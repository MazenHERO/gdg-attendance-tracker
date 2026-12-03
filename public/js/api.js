// Minimal API client for GDG Attendance Tracker backend (/api/*).

export class ApiError extends Error {
  constructor(message, { status = 0, code = null, details = null, network = false, auth = false } = {}) {
    super(message);
    this.name = 'ApiError';
    Object.assign(this, { status, code, details, network, auth });
  }
}

const AUTH_STORAGE_KEY = 'gdg-attendance-tracker:auth';

export function createApiClient({
  baseUrl = '',
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  timeoutMs = 20000,
} = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  let session = readSession();
  const listeners = new Set();

  function readSession() {
    try {
      const raw = storage?.getItem(AUTH_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed.token === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeSession(next) {
    session = next;
    try {
      if (next) {
        storage?.setItem(AUTH_STORAGE_KEY, JSON.stringify(next));
      } else {
        storage?.removeItem(AUTH_STORAGE_KEY);
      }
    } catch {
      /* ignore private-mode storage errors */
    }
    listeners.forEach((fn) => fn(session));
  }

  async function request(path, { method = 'GET', body, headers: extraHeaders = {}, skipAuth = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers = { ...extraHeaders };
    if (body !== undefined && !(body instanceof FormData)) {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    }
    if (!skipAuth && session?.token) {
      headers.Authorization = `Bearer ${session.token}`;
    }

    let res;
    let text = '';
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : (body instanceof FormData ? body : JSON.stringify(body)),
        signal: controller.signal,
        cache: 'no-store',
      });
      text = await res.text();
    } catch {
      throw new ApiError('Unable to reach the server. Check your connection and try again.', { network: true });
    } finally {
      clearTimeout(timer);
    }

    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (res.status === 401) {
      if (!skipAuth) {
        writeSession(null);
      }
      const msg = data?.error || data?.message || 'Session expired. Please sign in again.';
      throw new ApiError(msg, { status: 401, code: data?.code || null, details: data, auth: true });
    }

    if (res.status >= 500 && data === null) {
      throw new ApiError('The server encountered an unexpected error.', { status: res.status, network: true });
    }

    if (!res.ok) {
      const msg = (typeof data?.error === 'string' ? data.error : data?.error?.message)
        || data?.message
        || `Request failed (${res.status})`;
      throw new ApiError(msg, {
        status: res.status,
        code: data?.code || null,
        details: data,
      });
    }

    return data;
  }

  return {
    get session() {
      return session;
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async signIn(email, password) {
      const data = await request('/api/auth/signin', {
        method: 'POST',
        body: { email: String(email || '').trim(), password: String(password || '') },
        skipAuth: true,
      });
      if (!data?.token || !data?.user) {
        throw new ApiError('Invalid sign-in response from server.');
      }
      writeSession({ token: data.token, user: data.user });
      return session;
    },
    async signOut() {
      const current = session;
      writeSession(null);
      if (current?.token) {
        await request('/api/auth/signout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${current.token}` },
          skipAuth: true,
        }).catch(() => {});
      }
    },
    async me() {
      const data = await request('/api/me');
      const user = data?.user || data;
      if (session && user) {
        writeSession({ ...session, user });
      }
      return user;
    },
    request,
  };
}
