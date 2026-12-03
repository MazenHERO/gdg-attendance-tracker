import crypto from 'node:crypto';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createDatabase, seedDevStaff, DEV_ACCOUNTS, DEV_PASSWORD } from './db/client.js';
import { createEmailProvider } from './email/provider.js';
import { createGoogleSheetsClient } from './import/google-sheets.js';
import { createAttendanceService } from './services/sync-service.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const padded = String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signJwt(payload, secret, ttlSeconds = 12 * 60 * 60) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const body = { ...payload, iat: now, exp: now + ttlSeconds };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedBody = base64UrlEncode(JSON.stringify(body));
  const signingInput = `${encodedHeader}.${encodedBody}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedBody, encodedSig] = parts;
  const signingInput = `${encodedHeader}.${encodedBody}`;
  const expectedSig = base64UrlEncode(crypto.createHmac('sha256', secret).update(signingInput).digest());

  const actualBuf = Buffer.from(encodedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(encodedHeader));
    if (header?.alg !== 'HS256') return null;
    const payload = JSON.parse(base64UrlDecode(encodedBody));
    if (payload?.exp && Math.floor(Date.now() / 1000) > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const map = new Map();
  if (!cookieHeader) return map;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map.set(key, decodeURIComponent(val));
  }
  return map;
}

function extractToken(req) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies.get('gdg_session') || null;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request payload too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 });
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function assertUuid(id, label = 'ID') {
  if (!UUID_RE.test(String(id || ''))) {
    throw Object.assign(new Error(`Invalid ${label}`), { statusCode: 400 });
  }
}

export async function startServer({
  port = 0,
  dataDir,
  emailProvider: providedEmailProvider,
  sheetsClient: providedSheetsClient,
  syncIntervalMs = 0,
  quiet = false,
  hubAuth = false,
  verifyHubToken = null,
  hubSupabaseUrl = process.env.HUB_SUPABASE_URL || 'https://chrtqjkiisonqyfovcih.supabase.co',
  hubSupabaseKey = process.env.HUB_SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_zvszN9bdzb_WlrkhrKlzug_bR9xamoX',
} = {}) {
  const db = await createDatabase({ dataDir });
  const isDevMode = process.env.NODE_ENV !== 'production';
  const useHubAuth = Boolean(hubAuth || typeof verifyHubToken === 'function');
  const hubBase = String(hubSupabaseUrl || '').replace(/\/+$/, '');
  const hubKey = String(hubSupabaseKey || '').trim();
  if (isDevMode) {
    await seedDevStaff(db);
  }

  const emailProvider =
    providedEmailProvider ||
    createEmailProvider({
      mode: process.env.EMAIL_MODE || 'dry_run',
      resendApiKey: process.env.RESEND_API_KEY || '',
      fromAddress: process.env.EMAIL_FROM || 'GDG AASTMT <attendance@gdg-aastmt.example>',
      testRecipients: process.env.EMAIL_TEST_RECIPIENTS
        ? process.env.EMAIL_TEST_RECIPIENTS.split(',').map((s) => s.trim()).filter(Boolean)
        : [],
      redirectTo: process.env.EMAIL_REDIRECT_TO || '',
    });

  const sheetsClient =
    providedSheetsClient ||
    createGoogleSheetsClient({
      serviceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
    });

  const service = createAttendanceService({ db, emailProvider, sheetsClient });
  const jwtSecret = process.env.AUTH_JWT_SECRET || process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
  const expectedPassword = process.env.DEV_STAFF_PASSWORD || DEV_PASSWORD;

  async function syncHubStaffRow({ userId, email, displayName, isOperations, isActiveStaff }) {
    if (!isActiveStaff) {
      await db
        .query(
          `update public.staff
           set active = false, updated_at = now()
           where active = true and (user_id = $1 or lower(email) = $2)`,
          [userId, email],
        )
        .catch(() => {});
      return;
    }

    const nextRole = isOperations ? 'operations' : 'instructor';
    await db.transaction(async (client) => {
      await client.query(
        `update public.staff
         set email = 'legacy+' || user_id::text || '@gdg-aastmt.invalid',
             active = false,
             updated_at = now()
         where lower(email) = $1 and user_id <> $2`,
        [email, userId],
      );
      await client.query(
        `insert into public.staff (user_id, email, display_name, role, active, updated_at)
         values ($1, $2, $3, $4, true, now())
         on conflict (user_id) do update
           set email = excluded.email,
               display_name = excluded.display_name,
               role = excluded.role,
               active = true,
               updated_at = now()`,
        [userId, email, displayName, nextRole],
      );
    });
  }

  async function resolveHubPayload(token) {
    if (typeof verifyHubToken === 'function') {
      return await verifyHubToken(token);
    }

    let userRes;
    try {
      userRes = await fetch(`${hubBase}/auth/v1/user`, {
        headers: {
          apikey: hubKey,
          Authorization: `Bearer ${token}`,
        },
      });
    } catch {
      throw Object.assign(new Error('Unable to reach GDG Hub authentication service'), { statusCode: 502 });
    }
    if (!userRes.ok) {
      throw Object.assign(new Error('Invalid or expired session'), { statusCode: 401 });
    }
    const authUser = await userRes.json().catch(() => null);
    if (!authUser?.id || !authUser?.email_confirmed_at || !String(authUser?.email || '').trim()) {
      throw Object.assign(new Error('Signed-in account has no verified email'), { statusCode: 403 });
    }

    let rpcRes;
    try {
      rpcRes = await fetch(`${hubBase}/rest/v1/rpc/my_hub_access`, {
        method: 'POST',
        headers: {
          apikey: hubKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
    } catch {
      throw Object.assign(new Error('Unable to verify GDG Hub staff permissions'), { statusCode: 502 });
    }
    if (!rpcRes.ok) {
      throw Object.assign(new Error(`Failed to verify GDG Hub permissions (${rpcRes.status})`), { statusCode: 502 });
    }
    const rawRpc = await rpcRes.json().catch(() => null);
    const hubAccess = Array.isArray(rawRpc) ? rawRpc[0] : rawRpc;
    return { authUser, hubAccess };
  }

  async function authenticateHub(req) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token) return { errorStatus: 401, error: 'Authentication required' };

    let payload;
    try {
      payload = await resolveHubPayload(token);
    } catch (err) {
      return {
        errorStatus: err?.statusCode || 502,
        error: err?.message || 'Failed to verify Hub session',
        code: err?.code || null,
      };
    }

    if (!payload) {
      return { errorStatus: 401, error: 'Invalid or expired session' };
    }
    if (payload.errorStatus) {
      return payload;
    }

    const authUser = payload.authUser || payload.user || null;
    const hubAccess = payload.hubAccess || payload;
    const authEmail = String(authUser?.email || '').trim().toLowerCase();
    if (!authUser?.id || !authUser?.email_confirmed_at || !authEmail) {
      return { errorStatus: 403, error: 'Signed-in account has no verified email' };
    }
    if (!hubAccess || typeof hubAccess !== 'object') {
      return { errorStatus: 502, error: 'Invalid GDG Hub permissions response' };
    }

    const isOperations = Boolean(hubAccess.is_operations);
    const isActiveStaff = Boolean(hubAccess.is_active_staff);
    const assignedTracks = Array.isArray(hubAccess.assigned_tracks) ? hubAccess.assigned_tracks : [];
    const assignedTrackSlugs = new Set(
      assignedTracks.map((t) => String(t?.slug || '').toLowerCase()).filter(Boolean),
    );
    const assignedTrackIds = new Set(
      assignedTracks.map((t) => String(t?.attendance_track_id || '')).filter(Boolean),
    );
    const hasAttendanceAccess =
      isOperations || (isActiveStaff && (assignedTrackSlugs.size > 0 || assignedTrackIds.size > 0));

    const rawName = String(
      hubAccess.display_name ||
        authUser?.user_metadata?.full_name ||
        authUser?.user_metadata?.name ||
        authEmail.split('@')[0] ||
        authEmail,
    ).trim();
    const displayName = rawName.slice(0, 80) || authEmail.slice(0, 80);

    await syncHubStaffRow({
      userId: String(authUser.id),
      email: authEmail,
      displayName,
      isOperations,
      isActiveStaff,
    });

    return {
      user: {
        user_id: String(authUser.id),
        email: authEmail,
        display_name: displayName,
        role: isOperations ? 'operations' : isActiveStaff ? 'instructor' : null,
        is_operations: isOperations,
        is_active_staff: isActiveStaff,
        has_staff_access: hasAttendanceAccess,
        assigned_tracks: assignedTracks,
        assignedTrackSlugs,
        assignedTrackIds,
      },
    };
  }

  async function authenticate(req) {
    if (useHubAuth) {
      return authenticateHub(req);
    }
    const token = extractToken(req);
    if (!token) return { errorStatus: 401, error: 'Authentication required' };
    const claims = verifyJwt(token, jwtSecret);
    if (!claims?.sub) return { errorStatus: 401, error: 'Invalid or expired session' };

    const res = await db.query(
      `select user_id, email, display_name, role, active
       from public.staff
       where user_id = $1 and active = true
       limit 1`,
      [claims.sub],
    );
    const staff = res.rows[0];
    if (!staff) {
      return { errorStatus: 403, error: 'Account is not active GDG staff' };
    }
    return { user: staff };
  }

  async function requireStaff(req, res) {
    const auth = await authenticate(req);
    if (auth.error) {
      sendJson(res, auth.errorStatus, {
        error: auth.error,
        ...(auth.code ? { code: auth.code } : {}),
      });
      return null;
    }
    if (useHubAuth && !auth.user.has_staff_access) {
      sendJson(res, 403, {
        error: 'No staff access assigned. Ask Operations to assign you a track from GDG Hub.',
        code: 'NO_STAFF_ACCESS',
      });
      return null;
    }
    return auth.user;
  }

  async function requireOperations(req, res) {
    const user = await requireStaff(req, res);
    if (!user) return null;
    if (useHubAuth ? !user.is_operations : user.role !== 'operations') {
      sendJson(res, 403, { error: 'Operations role required' });
      return null;
    }
    return user;
  }

  async function serveStatic(pathname, res) {
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = path.resolve(PUBLIC_DIR, relPath);
    if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    try {
      const content = await readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(content);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'EISDIR') {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      throw err;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/config.js') {
        const config = {
          appName: 'GDG AASTMT Attendance Tracker',
          hubUrl: process.env.HUB_URL || 'https://mazenhero.github.io/gdg-aastmt-hub/',
          devMode: isDevMode,
          devAccounts: isDevMode
            ? DEV_ACCOUNTS.map((a) => ({ email: a.email, name: a.name, role: a.role }))
            : [],
          sheetsConfigured: Boolean(sheetsClient?.isConfigured?.()),
          emailMode: emailProvider.mode,
        };
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(`window.__APP_CONFIG__ = ${JSON.stringify(config)};\n`);
        return;
      }

      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        await serveStatic(pathname, res);
        return;
      }

      // Auth routes
      if (method === 'POST' && pathname === '/api/auth/signin') {
        if (!isDevMode || process.env.NODE_ENV === 'production') {
          sendJson(res, 403, { error: 'Password sign-in is disabled in production' });
          return;
        }

        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (!email || !password) {
          sendJson(res, 400, { error: 'Email and password are required' });
          return;
        }

        if (password !== expectedPassword) {
          sendJson(res, 401, { error: 'Invalid credentials' });
          return;
        }

        const staffRes = await db.query(
          `select user_id, email, display_name, role, active
           from public.staff
           where lower(email) = $1 and active = true
           limit 1`,
          [email],
        );
        const staff = staffRes.rows[0];
        if (!staff) {
          sendJson(res, 403, { error: 'Account is not authorized as GDG staff' });
          return;
        }

        const token = signJwt(
          { sub: staff.user_id, email: staff.email, role: staff.role, name: staff.display_name },
          jwtSecret,
        );
        sendJson(
          res,
          200,
          { token, user: staff },
          {
            'Set-Cookie': `gdg_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`,
          },
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/signout') {
        sendJson(
          res,
          200,
          { ok: true },
          {
            'Set-Cookie': 'gdg_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
          },
        );
        return;
      }

      if (method === 'GET' && pathname === '/api/me') {
        if (useHubAuth) {
          const auth = await authenticate(req);
          if (auth.error) {
            sendJson(res, auth.errorStatus, {
              error: auth.error,
              ...(auth.code ? { code: auth.code } : {}),
            });
            return;
          }
          const u = auth.user;
          sendJson(res, 200, {
            user: {
              user_id: u.user_id,
              email: u.email,
              display_name: u.display_name,
              role: u.role,
              is_operations: u.is_operations,
              has_staff_access: u.has_staff_access,
              assigned_tracks: u.assigned_tracks,
            },
          });
          return;
        }
        const user = await requireStaff(req, res);
        if (!user) return;
        sendJson(res, 200, { user });
        return;
      }

      // Staff track routes
      if (method === 'GET' && pathname === '/api/tracks') {
        const user = await requireStaff(req, res);
        if (!user) return;
        let tracks;
        if (useHubAuth) {
          const allTracks = await service.listTracksForUser({ ...user, role: 'operations' });
          tracks = user.is_operations
            ? allTracks
            : allTracks
                .filter((t) => {
                  if (!t.enabled) return false;
                  const id = String(t.id || '');
                  const slug = String(t.slug || '').toLowerCase();
                  return user.assignedTrackIds.has(id) || (Boolean(slug) && user.assignedTrackSlugs.has(slug));
                })
                .map((t) => ({ ...t, assigned_instructors: [] }));
        } else {
          tracks = await service.listTracksForUser(user);
        }
        sendJson(res, 200, { tracks });
        return;
      }

      let match = pathname.match(/^\/api\/tracks\/([^/]+)\/attendance$/);
      if (method === 'GET' && match) {
        const user = await requireStaff(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        if (useHubAuth) {
          const trackRes = await db.query(
            `select id, slug, enabled from public.tracks where id = $1 limit 1`,
            [trackId],
          );
          const trackRow = trackRes.rows[0];
          if (!trackRow) {
            sendJson(res, user.is_operations ? 404 : 403, {
              error: user.is_operations ? 'Track not found' : 'You do not have access to this track',
            });
            return;
          }
          const allowed =
            user.is_operations ||
            (Boolean(trackRow.enabled) &&
              (user.assignedTrackIds.has(String(trackRow.id)) ||
                user.assignedTrackSlugs.has(String(trackRow.slug || '').toLowerCase())));
          if (!allowed) {
            sendJson(res, 403, { error: 'You do not have access to this track' });
            return;
          }
        } else {
          const allowed = await service.userCanAccessTrack(user, trackId);
          if (!allowed) {
            sendJson(res, 403, { error: 'You do not have access to this track' });
            return;
          }
        }
        const periodId = url.searchParams.get('periodId') || null;
        const q = url.searchParams.get('q') || '';
        const data = await service.getTrackAttendance(trackId, { periodId, q });
        const isOps = useHubAuth ? user.is_operations : user.role === 'operations';
        if (!isOps) {
          data.students = data.students.map(({ roster_email, ...rest }) => ({
            ...rest,
            roster_matched: rest.roster_status === 'valid' && Boolean(roster_email),
          }));
        }
        sendJson(res, 200, data);
        return;
      }

      // Operations-only routes
      if (method === 'GET' && pathname === '/api/sheets/tabs') {
        const user = await requireOperations(req, res);
        if (!user) return;
        const spreadsheetId = url.searchParams.get('spreadsheetId') || undefined;
        const data = await service.listSheetTabs(spreadsheetId);
        sendJson(res, 200, data);
        return;
      }

      if (method === 'POST' && pathname === '/api/tracks') {
        const user = await requireOperations(req, res);
        if (!user) return;
        const body = await readJsonBody(req);
        const track = await service.createTrack(user, body);
        sendJson(res, 201, { track });
        return;
      }

      match = pathname.match(/^\/api\/tracks\/([^/]+)$/);
      if (method === 'PATCH' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        const body = await readJsonBody(req);
        const track = await service.updateTrack(user, trackId, body);
        sendJson(res, 200, { track });
        return;
      }

      match = pathname.match(/^\/api\/tracks\/([^/]+)\/sync$/);
      if (method === 'POST' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        const body = await readJsonBody(req);
        const result = await service.syncTrack({
          actor: user,
          trackId,
          source: body.source || (body.csvText != null ? 'csv' : 'google_sheets'),
          csvText: body.csvText ?? null,
          dryRun: Boolean(body.dryRun),
          dispatchEmails: body.dispatchEmails !== false,
        });
        sendJson(res, 200, result);
        return;
      }

      match = pathname.match(/^\/api\/tracks\/([^/]+)\/first-import-decision$/);
      if (method === 'POST' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        const body = await readJsonBody(req);
        const result = await service.applyFirstImportDecision({
          actor: user,
          trackId,
          action: body.action,
          studentCodes: body.studentCodes || [],
          enableAutomation: Boolean(body.enableAutomation),
          dryRun: Boolean(body.dryRun),
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/roster') {
        const user = await requireOperations(req, res);
        if (!user) return;
        const data = await service.getRosterAndIssues();
        sendJson(res, 200, data);
        return;
      }

      if (method === 'POST' && pathname === '/api/roster/preview') {
        const user = await requireOperations(req, res);
        if (!user) return;
        const body = await readJsonBody(req);
        const csvText = body.csvText ?? body.csv ?? '';
        const preview = service.previewRosterCsv(csvText);
        sendJson(res, 200, preview);
        return;
      }

      if (method === 'POST' && pathname === '/api/roster/import') {
        const user = await requireOperations(req, res);
        if (!user) return;
        const body = await readJsonBody(req);
        const csvText = body.csvText ?? body.csv ?? '';
        const fileName = String(body.fileName || 'roster.csv');
        const result = await service.importRosterCsv(user, csvText, fileName);
        sendJson(res, 200, result);
        return;
      }

      match = pathname.match(/^\/api\/roster\/issues\/([^/]+)\/resolve$/);
      if (method === 'POST' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const issueId = match[1];
        assertUuid(issueId, 'issue ID');
        const body = await readJsonBody(req);
        const result = await service.resolveRosterIssue(user, issueId, body);
        sendJson(res, 200, result);
        return;
      }

      match = pathname.match(/^\/api\/tracks\/([^/]+)\/deliveries$/);
      if (method === 'GET' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        const deliveries = await service.getDeliveries(trackId);
        sendJson(res, 200, { deliveries });
        return;
      }

      match = pathname.match(/^\/api\/tracks\/([^/]+)\/deliveries\/dispatch$/);
      if (method === 'POST' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        const body = await readJsonBody(req);
        const result = await service.dispatchQueue({
          trackId,
          dryRun: Boolean(body.dryRun),
          actor: user,
        });
        sendJson(res, 200, result);
        return;
      }

      match = pathname.match(/^\/api\/tracks\/([^/]+)\/dismissals$/);
      if (method === 'GET' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        const reviews = await service.getDismissalReviews(trackId);
        sendJson(res, 200, { reviews });
        return;
      }

      match = pathname.match(/^\/api\/dismissals\/([^/]+)\/decide$/);
      if (method === 'POST' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const reviewId = match[1];
        assertUuid(reviewId, 'review ID');
        const body = await readJsonBody(req);
        const result = await service.decideDismissalReview({
          actor: user,
          reviewId,
          decision: body.decision,
          note: body.note ?? '',
          dryRun: Boolean(body.dryRun),
        });
        sendJson(res, 200, result);
        return;
      }

      match = pathname.match(/^\/api\/tracks\/([^/]+)\/audit$/);
      if (method === 'GET' && match) {
        const user = await requireOperations(req, res);
        if (!user) return;
        const trackId = match[1];
        assertUuid(trackId, 'track ID');
        const limit = Number(url.searchParams.get('limit') || 100);
        const logs = await service.getAuditLogs(trackId, limit);
        sendJson(res, 200, { logs });
        return;
      }

      sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      if (status >= 500 && !quiet) {
        console.error('[server error]', err);
      }
      sendJson(res, status, { error: err?.message || 'Internal server error' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const serverAddr = server.address();
  const address = `http://127.0.0.1:${serverAddr.port}`;

  let syncTimer = null;
  if (syncIntervalMs > 0 && sheetsClient?.isConfigured?.()) {
    syncTimer = setInterval(async () => {
      try {
        const tracksRes = await db.query(
          `select id from public.tracks where enabled = true and automation_enabled = true`,
        );
        for (const t of tracksRes.rows) {
          await service.syncTrack({ trackId: t.id, source: 'google_sheets', dispatchEmails: false });
        }
        await service.dispatchQueue({});
      } catch (err) {
        if (!quiet) console.error('[scheduled sync error]', err);
      }
    }, syncIntervalMs);
    syncTimer.unref?.();
  }

  async function close() {
    if (syncTimer) clearInterval(syncTimer);
    await new Promise((resolve) => server.close(() => resolve()));
    await db.close();
  }

  return {
    server,
    db,
    service,
    address,
    emailProvider,
    close,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT || 4190);
  const intervalMin = Number(process.env.SYNC_INTERVAL_MINUTES || 0);
  const syncIntervalMs = intervalMin > 0 ? intervalMin * 60 * 1000 : 0;
  const instance = await startServer({
    port,
    dataDir: process.env.DATA_DIR || undefined,
    syncIntervalMs,
  });
  console.log(`GDG Attendance Tracker listening on ${instance.address}`);
}
