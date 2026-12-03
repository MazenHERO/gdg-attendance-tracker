// API & Auth client for GDG Attendance Tracker (/api/* and GDG Hub Supabase Auth).

export class ApiError extends Error {
  constructor(message, { status = 0, code = null, details = null, network = false, auth = false } = {}) {
    super(message);
    this.name = 'ApiError';
    Object.assign(this, { status, code, details, network, auth });
  }
}

export const AUTH_STORAGE_KEY = 'gdg-aastmt-hub:auth-session-v1';
const LEGACY_AUTH_STORAGE_KEY = 'gdg-attendance-tracker:auth';
const AUTH_CHANNEL_NAME = 'gdg-aastmt-hub-auth';
const DEFAULT_HUB_URL = 'https://mazenhero.github.io/gdg-aastmt-hub/';

export function buildHubSignInUrl(hubUrl, returnUrl = globalThis.location?.href || '') {
  const baseHub = String(hubUrl || DEFAULT_HUB_URL).trim() || DEFAULT_HUB_URL;
  let targetHub;
  try {
    targetHub = new URL(baseHub, globalThis.location?.href || DEFAULT_HUB_URL);
  } catch {
    targetHub = new URL(DEFAULT_HUB_URL);
  }
  targetHub.hash = '';

  let cleanReturn = '';
  if (returnUrl) {
    try {
      const parsedReturn = new URL(String(returnUrl), globalThis.location?.href || DEFAULT_HUB_URL);
      parsedReturn.hash = '';
      for (const sensitiveKey of [
        'access_token',
        'refresh_token',
        'token',
        'id_token',
        'provider_token',
        'error_description',
        'expires_in',
        'expires_at',
        'type',
      ]) {
        parsedReturn.searchParams.delete(sensitiveKey);
      }
      cleanReturn = parsedReturn.toString();
    } catch {
      cleanReturn = String(returnUrl).split('#')[0];
    }
  }

  if (cleanReturn) {
    targetHub.searchParams.set('returnTo', cleanReturn);
  }
  return targetHub.toString();
}

export function createApiClient({
  baseUrl = '',
  attendanceApiKey = '',
  supabaseUrl = '',
  supabaseKey = '',
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  timeoutMs = 20000,
  broadcastChannelFactory = typeof globalThis.BroadcastChannel === 'function'
    ? (name) => new globalThis.BroadcastChannel(name)
    : null,
  locks = globalThis.navigator?.locks || null,
  windowObj = globalThis,
} = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(attendanceApiKey || '').trim();
  const sbBase = String(supabaseUrl || '').replace(/\/+$/, '');
  const sbKey = String(supabaseKey || '').trim();
  const isSupabaseAuth = Boolean(sbBase && sbKey);

  if (isSupabaseAuth) {
    try {
      storage?.removeItem(LEGACY_AUTH_STORAGE_KEY);
    } catch {
      /* ignore private-mode storage errors */
    }
  }

  let session = readSession();
  let refreshing = null;
  const listeners = new Set();

  let channel = null;
  if (broadcastChannelFactory) {
    try {
      channel = broadcastChannelFactory(AUTH_CHANNEL_NAME);
    } catch {
      channel = null;
    }
  }

  function normalizeStoredSession(rawObj) {
    if (!rawObj || typeof rawObj !== 'object') return null;
    const token =
      typeof rawObj.access_token === 'string' && rawObj.access_token
        ? rawObj.access_token
        : typeof rawObj.token === 'string' && rawObj.token
          ? rawObj.token
          : null;
    if (!token) return null;
    return {
      access_token: token,
      token,
      refresh_token: rawObj.refresh_token || null,
      expires_at: rawObj.expires_at ?? null,
      user: rawObj.user ?? null,
    };
  }

  function readSession() {
    try {
      const raw = storage?.getItem(AUTH_STORAGE_KEY);
      if (!raw) return null;
      return normalizeStoredSession(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  function notifyListeners() {
    listeners.forEach((fn) => fn(session));
  }

  function writeSession(next, { broadcast = true } = {}) {
    const normalized = normalizeStoredSession(next);
    session = normalized;
    try {
      if (normalized) {
        const persisted = {
          access_token: normalized.access_token,
          refresh_token: normalized.refresh_token,
          expires_at: normalized.expires_at,
          user: normalized.user,
        };
        storage?.setItem(AUTH_STORAGE_KEY, JSON.stringify(persisted));
      } else {
        storage?.removeItem(AUTH_STORAGE_KEY);
        storage?.removeItem(LEGACY_AUTH_STORAGE_KEY);
      }
    } catch {
      /* ignore private-mode storage errors */
    }

    if (broadcast && channel) {
      try {
        channel.postMessage({
          type: normalized ? 'session' : 'signout',
          session: normalized
            ? {
                access_token: normalized.access_token,
                refresh_token: normalized.refresh_token,
                expires_at: normalized.expires_at,
                user: normalized.user,
              }
            : null,
        });
      } catch {
        /* ignore closed channel */
      }
    }
    notifyListeners();
  }

  function syncFromExternal(nextRaw) {
    const normalized = normalizeStoredSession(nextRaw);
    const prevToken = session?.access_token || null;
    const nextToken = normalized?.access_token || null;
    const prevUserId = session?.user?.user_id || null;
    const nextUserId = normalized?.user?.user_id || null;
    if (prevToken === nextToken && prevUserId === nextUserId && Boolean(session) === Boolean(normalized)) {
      return;
    }
    session = normalized;
    notifyListeners();
  }

  if (windowObj && typeof windowObj.addEventListener === 'function') {
    windowObj.addEventListener('storage', (event) => {
      if (event?.key === AUTH_STORAGE_KEY || event?.key === null) {
        syncFromExternal(readSession());
      }
    });
  }

  if (channel) {
    const onMessage = (event) => {
      const msg = event?.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'signout') {
        syncFromExternal(null);
      } else if (msg.type === 'session') {
        syncFromExternal(readSession() || msg.session);
      }
    };
    if (typeof channel.addEventListener === 'function') {
      channel.addEventListener('message', onMessage);
    } else {
      channel.onmessage = onMessage;
    }
  }

  function normalizeSupabaseSession(data, existingUser = null) {
    const token = data.access_token || data.token;
    return {
      access_token: token,
      token,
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

  async function runWithRefreshLock(fn) {
    if (locks && typeof locks.request === 'function') {
      return locks.request('gdg-aastmt-hub-refresh', fn);
    }
    return fn();
  }

  async function refreshSession() {
    if (!isSupabaseAuth || !session?.refresh_token) {
      throw new ApiError('Session expired. Please sign in again.', { status: 401, auth: true });
    }
    refreshing ??= runWithRefreshLock(async () => {
      const latest = readSession();
      if (
        latest?.access_token &&
        latest.access_token !== session?.access_token &&
        (!latest.expires_at || latest.expires_at - 60 >= Date.now() / 1000)
      ) {
        writeSession(latest, { broadcast: false });
        return session;
      }

      const refreshToken = latest?.refresh_token || session?.refresh_token;
      if (!refreshToken) {
        throw new ApiError('Session expired. Please sign in again.', { status: 401, auth: true });
      }

      const data = await authRequest('/auth/v1/token?grant_type=refresh_token', {
        body: { refresh_token: refreshToken },
      });
      writeSession(normalizeSupabaseSession(data, latest?.user ?? session?.user));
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
      if (session?.refresh_token) {
        await refreshSession();
      }
    }

    const sendRequest = async () => {
      const headers = { ...extraHeaders };
      if (body !== undefined && !(body instanceof FormData)) {
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      }
      const targetApiKey = apiKey || sbKey;
      if (targetApiKey) {
        headers.apikey = targetApiKey;
      }
      if (!skipAuth && session?.token) {
        headers.Authorization = `Bearer ${session.token}`;
      }
      return rawFetch(`${base}${path}`, { method, body, headers });
    };

    let { res, data } = await sendRequest();

    if (res.status === 401 && !skipAuth && isSupabaseAuth && session?.refresh_token) {
      await refreshSession();
      ({ res, data } = await sendRequest());
    }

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
      writeSession({ access_token: data.token, user: data.user });
      return session;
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
