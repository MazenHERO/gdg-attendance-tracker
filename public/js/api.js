// API & Auth client for GDG Attendance Tracker (/api/* and optional Supabase Auth).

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
  supabaseUrl = '',
  supabaseKey = '',
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  timeoutMs = 20000,
} = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const sbBase = String(supabaseUrl || '').replace(/\/+$/, '');
  const sbKey = String(supabaseKey || '').trim();
  const isSupabaseAuth = Boolean(sbBase && sbKey);

  let session = readSession();
  let refreshing = null;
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

  function normalizeSupabaseSession(data, existingUser = null) {
    return {
      token: data.access_token,
      refresh_token: data.refresh_token || session?.refresh_token || null,
      expires_at:
        Number(data.expires_at) ||
        Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
      user: existingUser ?? session?.user ?? null,
    };
  }

  async function rawFetch(fullUrl, { method = 'GET', body, headers = {} } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res;
    let text = '';
    try {
      res = await fetchImpl(fullUrl, {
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
    return { res, data };
  }

  function extractErrorMessage(data, fallback) {
    return (typeof data?.error === 'string' ? data.error : data?.error?.message)
      || data?.error_description
      || data?.msg
      || data?.message
      || fallback;
  }

  async function authRequest(path, { method = 'POST', body, bearerToken = null } = {}) {
    const headers = {
      apikey: sbKey,
      'Content-Type': 'application/json',
    };
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
    }
    const { res, data } = await rawFetch(`${sbBase}${path}`, { method, body, headers });
    if (!res.ok) {
      throw new ApiError(extractErrorMessage(data, `Authentication failed (${res.status})`), {
        status: res.status,
        code: data?.error_code || data?.code || null,
        details: data,
        auth: res.status === 401,
      });
    }
    return data;
  }

  async function refreshSession() {
    if (!isSupabaseAuth || !session?.refresh_token) {
      throw new ApiError('Session expired. Please sign in again.', { status: 401, auth: true });
    }
    refreshing ??= authRequest('/auth/v1/token?grant_type=refresh_token', {
      body: { refresh_token: session.refresh_token },
    })
      .then((data) => {
        writeSession(normalizeSupabaseSession(data, session?.user));
        return session;
      })
      .catch((err) => {
        if (!err.network) writeSession(null);
        throw err.network
          ? err
          : new ApiError('Session expired. Please sign in again.', { status: 401, auth: true });
      })
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  }

  async function request(path, { method = 'GET', body, headers: extraHeaders = {}, skipAuth = false } = {}) {
    if (!skipAuth && isSupabaseAuth && session?.expires_at && session.expires_at - 60 < Date.now() / 1000) {
      await refreshSession();
    }

    const headers = { ...extraHeaders };
    if (body !== undefined && !(body instanceof FormData)) {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    }
    if (sbKey) {
      headers.apikey = sbKey;
    }
    if (!skipAuth && session?.token) {
      headers.Authorization = `Bearer ${session.token}`;
    }

    const { res, data } = await rawFetch(`${base}${path}`, { method, body, headers });

    if (res.status === 401) {
      if (!skipAuth) {
        writeSession(null);
      }
      const msg = extractErrorMessage(data, 'Session expired. Please sign in again.');
      throw new ApiError(msg, { status: 401, code: data?.code || null, details: data, auth: true });
    }

    if (res.status >= 500 && data === null) {
      throw new ApiError('The server encountered an unexpected error.', { status: res.status, network: true });
    }

    if (!res.ok) {
      const msg = extractErrorMessage(data, `Request failed (${res.status})`);
      throw new ApiError(msg, {
        status: res.status,
        code: data?.code || null,
        details: data,
      });
    }

    return data;
  }

  async function me() {
    const data = await request('/api/me');
    const user = data?.user || data;
    if (session && user) {
      writeSession({ ...session, user });
    }
    return user;
  }

  return {
    get isSupabaseAuth() {
      return isSupabaseAuth;
    },
    get session() {
      return session;
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async signIn(email, password) {
      const cleanEmail = String(email || '').trim();
      const rawPassword = String(password || '');
      if (isSupabaseAuth) {
        const data = await authRequest('/auth/v1/token?grant_type=password', {
          body: { email: cleanEmail, password: rawPassword },
        });
        if (!data?.access_token) {
          throw new ApiError('Invalid sign-in response from authentication service.');
        }
        writeSession(normalizeSupabaseSession(data));
        try {
          await me();
        } catch (err) {
          writeSession(null);
          throw err;
        }
        return session;
      }

      const data = await request('/api/auth/signin', {
        method: 'POST',
        body: { email: cleanEmail, password: rawPassword },
        skipAuth: true,
      });
      if (!data?.token || !data?.user) {
        throw new ApiError('Invalid sign-in response from server.');
      }
      writeSession({ token: data.token, user: data.user });
      return session;
    },
    async signUp(email, password, redirectTo = '') {
      if (!isSupabaseAuth) {
        throw new ApiError('Self-registration is only available with Supabase authentication.');
      }
      const query = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : '';
      const data = await authRequest(`/auth/v1/signup${query}`, {
        body: { email: String(email || '').trim(), password: String(password || '') },
      });
      if (data?.access_token) {
        writeSession(normalizeSupabaseSession(data));
        try {
          await me();
        } catch (err) {
          writeSession(null);
          throw err;
        }
        return { session, confirmationRequired: false };
      }
      return { session: null, confirmationRequired: true };
    },
    async requestPasswordReset(email, redirectTo = '') {
      if (!isSupabaseAuth) {
        throw new ApiError('Password reset is managed through Supabase authentication.');
      }
      const query = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : '';
      await authRequest(`/auth/v1/recover${query}`, {
        body: { email: String(email || '').trim() },
      });
    },
    consumeUrlSession(hash) {
      const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
      if (params.get('error_description')) {
        return { error: params.get('error_description') };
      }
      if (!params.get('access_token')) return null;
      writeSession(
        normalizeSupabaseSession({
          access_token: params.get('access_token'),
          refresh_token: params.get('refresh_token'),
          expires_at: Number(params.get('expires_at')) || undefined,
          expires_in: params.get('expires_in'),
        }),
      );
      return { type: params.get('type') || 'signin' };
    },
    async setPassword(password) {
      if (!isSupabaseAuth || !session?.token) {
        throw new ApiError('No active session to update password.', { status: 401, auth: true });
      }
      return authRequest('/auth/v1/user', {
        method: 'PUT',
        body: { password: String(password || '') },
        bearerToken: session.token,
      });
    },
    async signOut() {
      const current = session;
      writeSession(null);
      if (current?.token) {
        if (isSupabaseAuth) {
          await authRequest('/auth/v1/logout', {
            bearerToken: current.token,
          }).catch(() => {});
        } else {
          await request('/api/auth/signout', {
            method: 'POST',
            headers: { Authorization: `Bearer ${current.token}` },
            skipAuth: true,
          }).catch(() => {});
        }
      }
    },
    me,
    request,
  };
}
