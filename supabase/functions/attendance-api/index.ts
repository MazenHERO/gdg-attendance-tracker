// Supabase Edge Function: attendance-api
// Serves the authenticated REST API for the static GDG Attendance Tracker dashboard
// using Supabase Auth JWT verification and PostgREST with service_role privileges.

import { parseCsvGrid, parseAuthorizedRosterCsv } from './csv.js';
import { parseTrackGrid } from './workbook-parser.js';
import { normalizeMark, evaluateStudentAttendance } from './attendance.js';
import { buildWarningEmail, buildDismissalEmail } from './template.js';

const DEFAULT_SPREADSHEET_ID = '1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50';
const SHEETS_READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const HUB_SUPABASE_URL = (Deno.env.get('HUB_SUPABASE_URL') || 'https://chrtqjkiisonqyfovcih.supabase.co').replace(/\/+$/, '');
const HUB_SUPABASE_PUBLISHABLE_KEY =
  Deno.env.get('HUB_SUPABASE_PUBLISHABLE_KEY') || 'sb_publishable_zvszN9bdzb_WlrkhrKlzug_bR9xamoX';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STUDENT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
};

class HttpError extends Error {
  statusCode: number;
  code: string | null;
  constructor(statusCode: number, message: string, code: string | null = null) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function assertUuid(id: string, label = 'ID'): string {
  if (!UUID_RE.test(String(id || ''))) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  return id;
}

function slugify(text: string): string {
  const base = String(text ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'track';
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(cleaned);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function createGoogleSheetsClient(serviceAccountRaw: string) {
  let creds: { client_email: string; private_key: string; token_uri: string } | null = null;
  const trimmed = String(serviceAccountRaw || '').trim();
  if (trimmed) {
    try {
      const parsed = trimmed.startsWith('{')
        ? JSON.parse(trimmed)
        : JSON.parse(atob(trimmed));
      if (parsed?.client_email && parsed?.private_key) {
        creds = {
          client_email: String(parsed.client_email).trim(),
          private_key: String(parsed.private_key).replace(/\\n/g, '\n').trim(),
          token_uri: String(parsed.token_uri || DEFAULT_TOKEN_URI).trim(),
        };
      }
    } catch {
      creds = null;
    }
  }

  let cachedToken = '';
  let expiresAtMs = 0;

  function isConfigured() {
    return creds !== null;
  }

  async function getAccessToken(): Promise<string> {
    if (!creds) {
      throw new HttpError(503, 'Google Sheets service account is not configured');
    }
    if (cachedToken && Date.now() < expiresAtMs) {
      return cachedToken;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(
      JSON.stringify({
        iss: creds.client_email,
        scope: SHEETS_READONLY_SCOPE,
        aud: creds.token_uri,
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    );
    const signingInput = `${header}.${payload}`;
    const key = await crypto.subtle.importKey(
      'pkcs8',
      pemToArrayBuffer(creds.private_key),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sig = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      key,
      new TextEncoder().encode(signingInput),
    );
    const assertion = `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;

    const res = await fetch(creds.token_uri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new HttpError(502, `Failed to obtain Google OAuth2 token (HTTP ${res.status}): ${txt.slice(0, 200)}`);
    }

    const data = await res.json();
    if (!data?.access_token) {
      throw new HttpError(502, 'Google OAuth2 response did not include an access_token');
    }
    const ttlMs = Math.max(60, Number(data.expires_in) || 3600) * 1000;
    cachedToken = data.access_token;
    expiresAtMs = Date.now() + ttlMs - 60_000;
    return cachedToken;
  }

  async function listTabs(spreadsheetId: string) {
    const token = await getAccessToken();
    const id = String(spreadsheetId || DEFAULT_SPREADSHEET_ID).trim();
    const url = `${SHEETS_API_BASE}/${encodeURIComponent(id)}?fields=sheets.properties(sheetId,title,index)`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new HttpError(502, `Failed to list Google Sheet tabs (HTTP ${res.status}): ${txt.slice(0, 200)}`);
    }
    const data = await res.json();
    return (Array.isArray(data?.sheets) ? data.sheets : []).map((sheet: Record<string, Record<string, unknown>>) => ({
      sheetId: String(sheet?.properties?.sheetId ?? ''),
      title: String(sheet?.properties?.title ?? ''),
      index: Number(sheet?.properties?.index ?? 0),
    }));
  }

  async function fetchTabGrid(spreadsheetId: string, sheetGid: string) {
    const id = String(spreadsheetId || DEFAULT_SPREADSHEET_ID).trim();
    const targetGid = String(sheetGid || '').trim();
    const tabs = await listTabs(id);
    const tab = tabs.find((t: { sheetId: string }) => t.sheetId === targetGid);
    if (!tab) {
      throw new HttpError(404, `Tab with sheetId "${targetGid}" not found in spreadsheet "${id}"`);
    }
    const escapedTitle = tab.title.replace(/'/g, "''");
    const encodedRange = encodeURIComponent(`'${escapedTitle}'`);
    const token = await getAccessToken();
    const url = `${SHEETS_API_BASE}/${encodeURIComponent(id)}/values/${encodedRange}?valueRenderOption=FORMATTED_VALUE`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new HttpError(502, `Failed to fetch grid for tab "${tab.title}" (HTTP ${res.status}): ${txt.slice(0, 200)}`);
    }
    const data = await res.json();
    const rawValues = Array.isArray(data?.values) ? data.values : [];
    const grid = rawValues.map((row: unknown[]) =>
      Array.isArray(row) ? row.map((cell) => (cell === null || cell === undefined ? '' : String(cell))) : [],
    );
    return { title: tab.title, grid };
  }

  return { isConfigured, listTabs, fetchTabGrid };
}

function createEmailClient() {
  const mode = Deno.env.get('EMAIL_MODE') || 'dry_run';
  const resendApiKey = Deno.env.get('RESEND_API_KEY') || '';
  const fromAddress = Deno.env.get('EMAIL_FROM') || 'GDG AASTMT <attendance@gdg-aastmt.example>';
  const redirectTo = String(Deno.env.get('EMAIL_REDIRECT_TO') || '').trim();
  const allowlist = new Set(
    String(Deno.env.get('EMAIL_TEST_RECIPIENTS') || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

  function resolveRecipient(to: string) {
    const intendedTo = String(to || '').trim();
    if (!intendedTo) {
      throw Object.assign(new Error('Recipient email address is required'), { permanent: true });
    }
    if (redirectTo) {
      return { targetTo: redirectTo, intendedTo };
    }
    if (allowlist.size > 0 && !allowlist.has(intendedTo.toLowerCase())) {
      throw Object.assign(
        new Error(`Refusing to send to "${intendedTo}": recipient is not in EMAIL_TEST_RECIPIENTS`),
        { permanent: true },
      );
    }
    return { targetTo: intendedTo, intendedTo };
  }

  async function send({
    to,
    replyTo,
    subject,
    text,
    idempotencyKey,
  }: {
    to: string;
    replyTo?: string;
    subject: string;
    text: string;
    idempotencyKey?: string;
  }) {
    const { targetTo, intendedTo } = resolveRecipient(to);
    if (mode !== 'resend') {
      return { status: 'dry_run', idempotencyKey, to: targetTo, intendedTo };
    }
    if (!resendApiKey) {
      throw Object.assign(new Error('RESEND_API_KEY is not configured'), { permanent: true });
    }
    const payload: Record<string, unknown> = {
      from: fromAddress,
      to: [targetTo],
      subject,
      text,
    };
    if (replyTo) payload.reply_to = replyTo;

    let res: Response;
    try {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw Object.assign(
        new Error(err instanceof Error ? err.message : 'Network error calling Resend'),
        { network: true, uncertain: true },
      );
    }

    const body = await res.json().catch(() => ({}));
    if (res.status >= 500) {
      throw Object.assign(
        new Error(body?.message || `Resend upstream error (${res.status})`),
        { network: true, uncertain: true },
      );
    }
    if (!res.ok) {
      throw Object.assign(
        new Error(body?.message || `Resend rejected email (${res.status})`),
        { permanent: true },
      );
    }
    return { providerMessageId: body?.id || null, accepted: true, to: targetTo, intendedTo };
  }

  async function reconcile({ providerMessageId }: { providerMessageId?: string | null }) {
    if (mode !== 'resend' || !providerMessageId || !resendApiKey) {
      return { state: 'unknown' };
    }
    try {
      const res = await fetch(`https://api.resend.com/emails/${encodeURIComponent(providerMessageId)}`, {
        headers: { Authorization: `Bearer ${resendApiKey}` },
      });
      if (res.status === 200) {
        return { state: 'sent', providerMessageId };
      }
    } catch {
      return { state: 'unknown' };
    }
    return { state: 'unknown' };
  }

  return { mode, send, reconcile };
}

async function dbRequest(path: string, init: RequestInit = {}) {
  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const res = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text().catch(() => '');
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg = (data as Record<string, string>)?.message || (data as Record<string, string>)?.error || `Database error (${res.status})`;
    throw new HttpError(res.status >= 400 && res.status < 500 ? res.status : 500, msg);
  }
  return data;
}

type HubAssignedTrack = {
  slug?: string;
  attendance_track_id?: string | null;
  [key: string]: unknown;
};

type HubUser = {
  user_id: string;
  email: string;
  display_name: string;
  role: 'operations' | 'instructor' | null;
  is_operations: boolean;
  is_active_staff: boolean;
  has_staff_access: boolean;
  assigned_tracks: HubAssignedTrack[];
  assignedTrackSlugs: Set<string>;
  assignedTrackIds: Set<string>;
};

async function syncAttendanceStaffRow({
  userId,
  email,
  displayName,
  isOperations,
  isActiveStaff,
}: {
  userId: string;
  email: string;
  displayName: string;
  isOperations: boolean;
  isActiveStaff: boolean;
}) {
  const staffRows = (await dbRequest('staff?select=user_id,email,display_name,role,active')) as Array<{
    user_id: string;
    email: string;
    display_name: string;
    role: 'instructor' | 'operations';
    active: boolean;
  }>;

  if (!isActiveStaff) {
    const matching = staffRows.filter(
      (s) =>
        Boolean(s.active) &&
        (s.user_id === userId || String(s.email || '').trim().toLowerCase() === email),
    );
    for (const row of matching) {
      await dbRequest(`staff?user_id=eq.${encodeURIComponent(row.user_id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          active: false,
          updated_at: new Date().toISOString(),
        }),
      }).catch(() => {});
    }
    return;
  }

  const nextRole: 'operations' | 'instructor' = isOperations ? 'operations' : 'instructor';
  const legacyConflict = staffRows.find(
    (s) => String(s.email || '').trim().toLowerCase() === email && s.user_id !== userId,
  );
  if (legacyConflict) {
    await dbRequest(`staff?user_id=eq.${encodeURIComponent(legacyConflict.user_id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        email: `legacy+${legacyConflict.user_id}@gdg-aastmt.invalid`,
        active: false,
        updated_at: new Date().toISOString(),
      }),
    });
  }

  const existing = staffRows.find((s) => s.user_id === userId);
  if (
    existing &&
    String(existing.email || '').trim().toLowerCase() === email &&
    existing.display_name === displayName &&
    existing.role === nextRole &&
    existing.active === true
  ) {
    return;
  }

  await dbRequest('staff?on_conflict=user_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({
      user_id: userId,
      email,
      display_name: displayName,
      role: nextRole,
      active: true,
      updated_at: new Date().toISOString(),
    }),
  });
}

async function authenticateHubUser(req: Request): Promise<HubUser> {
  const auth = req.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) {
    throw new HttpError(401, 'Authentication required');
  }

  let userRes: Response;
  try {
    userRes = await fetch(`${HUB_SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: HUB_SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${token}`,
      },
    });
  } catch {
    throw new HttpError(502, 'Unable to reach GDG Hub authentication service');
  }
  if (!userRes.ok) {
    throw new HttpError(401, 'Invalid or expired session');
  }

  const authUser = await userRes.json().catch(() => null);
  const authEmail = String(authUser?.email || '').trim().toLowerCase();
  if (!authUser?.id || !authUser?.email_confirmed_at || !authEmail) {
    throw new HttpError(403, 'Signed-in account has no verified email');
  }

  let rpcRes: Response;
  try {
    rpcRes = await fetch(`${HUB_SUPABASE_URL}/rest/v1/rpc/my_hub_access`, {
      method: 'POST',
      headers: {
        apikey: HUB_SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
  } catch {
    throw new HttpError(502, 'Unable to verify GDG Hub staff permissions');
  }
  if (!rpcRes.ok) {
    const txt = await rpcRes.text().catch(() => '');
    throw new HttpError(502, `Failed to verify GDG Hub permissions (${rpcRes.status}): ${txt.slice(0, 160)}`);
  }

  const rawRpc = await rpcRes.json().catch(() => null);
  const hubAccess = Array.isArray(rawRpc) ? rawRpc[0] : rawRpc;
  if (!hubAccess || typeof hubAccess !== 'object') {
    throw new HttpError(502, 'Invalid GDG Hub permissions response');
  }

  const isOperations = Boolean((hubAccess as Record<string, unknown>).is_operations);
  const isActiveStaff = Boolean((hubAccess as Record<string, unknown>).is_active_staff);
  const assignedTracksRaw = (hubAccess as Record<string, unknown>).assigned_tracks;
  const assignedTracks: HubAssignedTrack[] = Array.isArray(assignedTracksRaw) ? assignedTracksRaw : [];

  const assignedTrackSlugs = new Set(
    assignedTracks.map((t) => String(t?.slug || '').toLowerCase()).filter(Boolean),
  );
  const assignedTrackIds = new Set(
    assignedTracks.map((t) => String(t?.attendance_track_id || '')).filter(Boolean),
  );
  const hasAttendanceAccess =
    isOperations || (isActiveStaff && (assignedTrackSlugs.size > 0 || assignedTrackIds.size > 0));

  const rawName = String(
    (hubAccess as Record<string, unknown>).display_name ||
      authUser?.user_metadata?.full_name ||
      authUser?.user_metadata?.name ||
      authEmail.split('@')[0] ||
      authEmail,
  ).trim();
  const displayName = rawName.slice(0, 80) || authEmail.slice(0, 80);

  if (isActiveStaff) {
    await syncAttendanceStaffRow({
      userId: String(authUser.id),
      email: authEmail,
      displayName,
      isOperations,
      isActiveStaff,
    });
  } else {
    await syncAttendanceStaffRow({
      userId: String(authUser.id),
      email: authEmail,
      displayName,
      isOperations: false,
      isActiveStaff: false,
    }).catch(() => {});
  }

  return {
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
  };
}

function requireOperations(user: HubUser) {
  if (!user.is_operations) {
    throw new HttpError(403, 'Operations role required');
  }
}

async function getActivePeriod() {
  const rows = (await dbRequest('attendance_periods?is_active=eq.true&limit=1')) as Array<{
    id: string;
    name: string;
    is_active: boolean;
  }>;
  if (!rows[0]) {
    throw new HttpError(500, 'No active attendance period configured');
  }
  return rows[0];
}

async function writeAudit(actorId: string | null, action: string, trackId: string | null, details: Record<string, unknown>) {
  await dbRequest('audit_log', {
    method: 'POST',
    body: JSON.stringify({
      actor: actorId,
      action,
      track_id: trackId,
      details,
    }),
  });
}

async function ensureOpenIssue({
  trackId = null,
  periodId = null,
  studentCode = '',
  fullName = '',
  issueType,
  details,
}: {
  trackId?: string | null;
  periodId?: string | null;
  studentCode?: string;
  fullName?: string;
  issueType: string;
  details: string;
}) {
  const existing = (await dbRequest(
    `roster_issues?resolved=eq.false&student_code=eq.${encodeURIComponent(studentCode)}&issue_type=eq.${encodeURIComponent(issueType)}&select=id,track_id,period_id,full_name`,
  )) as Array<{ id: string; track_id: string | null; period_id: string | null; full_name: string }>;

  const match = existing.find((e) => e.track_id === trackId && e.period_id === periodId);
  if (match) {
    await dbRequest(`roster_issues?id=eq.${encodeURIComponent(match.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        ...(fullName ? { full_name: fullName } : {}),
        details,
      }),
    });
    return match.id;
  }

  const inserted = (await dbRequest('roster_issues', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      track_id: trackId,
      period_id: periodId,
      student_code: studentCode,
      full_name: fullName,
      issue_type: issueType,
      details,
    }),
  })) as Array<{ id: string }>;
  return inserted[0]?.id || null;
}

function userCanAccessTrack(user: HubUser, track: Record<string, unknown> | null | undefined): boolean {
  if (!track) return false;
  if (user.is_operations) return true;
  if (!track.enabled) return false;
  const id = String(track.id || '');
  const slug = String(track.slug || '').toLowerCase();
  return user.assignedTrackIds.has(id) || (Boolean(slug) && user.assignedTrackSlugs.has(slug));
}

async function listTracksForUser(user: HubUser) {
  if (!user.is_operations) {
    const tracks = (await dbRequest('tracks?order=created_at.asc')) as Array<Record<string, unknown>>;
    return tracks
      .filter((t) => userCanAccessTrack(user, t))
      .map((t) => ({
        ...t,
        assigned_instructors: [],
      }));
  }

  const [tracks, assignments, staffList] = await Promise.all([
    dbRequest('tracks?order=created_at.asc') as Promise<Array<Record<string, unknown>>>,
    dbRequest('track_instructors?select=track_id,staff_id') as Promise<Array<{ track_id: string; staff_id: string }>>,
    dbRequest('staff?active=eq.true&select=user_id,email,display_name') as Promise<Array<{ user_id: string; email: string; display_name: string }>>,
  ]);

  const staffById = new Map(staffList.map((s) => [s.user_id, s]));
  const instructorsByTrack = new Map<string, Array<{ user_id: string; email: string; display_name: string }>>();
  for (const a of assignments) {
    const st = staffById.get(a.staff_id);
    if (!st) continue;
    if (!instructorsByTrack.has(a.track_id)) instructorsByTrack.set(a.track_id, []);
    instructorsByTrack.get(a.track_id)!.push(st);
  }

  return tracks.map((t) => ({
    ...t,
    assigned_instructors: instructorsByTrack.get(String(t.id)) || [],
  }));
}

async function nextIdempotencyKey(trackId: string, periodId: string, studentCode: string, emailKind: string) {
  const rows = (await dbRequest(
    `email_deliveries?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&student_code=eq.${encodeURIComponent(studentCode)}&email_kind=eq.${encodeURIComponent(emailKind)}&status=in.(withdrawn,failed)&select=id`,
  )) as unknown[];
  const attempt = rows.length + 1;
  return attempt === 1
    ? `${emailKind}:${trackId}:${periodId}:${studentCode}`
    : `${emailKind}:${trackId}:${periodId}:${studentCode}:${attempt}`;
}

async function queueWarningDelivery(
  track: Record<string, unknown>,
  periodId: string,
  studentState: Record<string, unknown>,
  rosterEntry: Record<string, unknown> | null,
) {
  const trackId = String(track.id);
  const studentCode = String(studentState.student_code);
  const fullName = String(studentState.full_name || '');
  const absenceCount = Number(studentState.absence_count || 0);

  if (!rosterEntry || rosterEntry.status === 'missing_email' || !rosterEntry.email) {
    await ensureOpenIssue({
      trackId,
      periodId,
      studentCode,
      fullName,
      issueType: 'missing_email',
      details: `Student ${studentCode} reached ${absenceCount} absences but has no verified email in authorized_roster`,
    });
    return { queued: false, reason: 'missing_email' };
  }

  if (rosterEntry.status === 'conflicting') {
    await ensureOpenIssue({
      trackId,
      periodId,
      studentCode,
      fullName,
      issueType: 'conflicting_match',
      details: String(rosterEntry.conflict_details || `Conflicting roster match for ${studentCode}`),
    });
    return { queued: false, reason: 'conflicting_match' };
  }

  const existingActive = (await dbRequest(
    `email_deliveries?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&student_code=eq.${encodeURIComponent(studentCode)}&email_kind=eq.warning&status=in.(queued,sending,uncertain,sent,suppressed_baseline)&select=id&limit=1`,
  )) as unknown[];
  if (existingActive.length > 0) {
    return { queued: false, reason: 'already_exists' };
  }

  const { subject, text } = buildWarningEmail(track, studentState);
  const idempotencyKey = await nextIdempotencyKey(trackId, periodId, studentCode, 'warning');

  const inserted = (await dbRequest('email_deliveries?on_conflict=track_id,period_id,student_code,email_kind', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify({
      track_id: trackId,
      period_id: periodId,
      student_code: studentCode,
      email_kind: 'warning',
      recipient_email: String(rosterEntry.email),
      idempotency_key: idempotencyKey,
      absence_count_at_queue: absenceCount,
      missed_sessions_snapshot: studentState.missed_sessions || [],
      subject,
      body: text,
      status: 'queued',
    }),
  }).catch(async () => {
    // Fallback regular insert if partial unique index isn't targeted by on_conflict param
    return await dbRequest('email_deliveries', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        track_id: trackId,
        period_id: periodId,
        student_code: studentCode,
        email_kind: 'warning',
        recipient_email: String(rosterEntry.email),
        idempotency_key: idempotencyKey,
        absence_count_at_queue: absenceCount,
        missed_sessions_snapshot: studentState.missed_sessions || [],
        subject,
        body: text,
        status: 'queued',
      }),
    }).catch(() => []);
  })) as Array<{ id: string }>;

  return { queued: Boolean(inserted?.[0]), deliveryId: inserted?.[0]?.id || null };
}

async function dispatchQueue({
  trackId = null,
  dryRun = false,
  actorId = null,
  emailClient,
}: {
  trackId?: string | null;
  dryRun?: boolean;
  actorId?: string | null;
  emailClient: ReturnType<typeof createEmailClient>;
}) {
  let reconciledSent = 0;
  const reconciledReset = 0;
  let sent = 0;
  let withdrawn = 0;
  let uncertain = 0;
  let failed = 0;
  const dryRunPreview: Array<Record<string, unknown>> = [];

  const trackFilter = trackId ? `&track_id=eq.${encodeURIComponent(trackId)}` : '';
  const uncertainRows = (await dbRequest(
    `email_deliveries?status=eq.uncertain${trackFilter}&order=queued_at.asc`,
  )) as Array<Record<string, unknown>>;

  for (const delivery of uncertainRows) {
    const rec = await emailClient.reconcile({
      providerMessageId: delivery.provider_message_id as string | null,
    });
    if (rec?.state === 'sent') {
      await dbRequest(`email_deliveries?id=eq.${encodeURIComponent(String(delivery.id))}&status=eq.uncertain`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'sent',
          sent_at: delivery.sent_at || new Date().toISOString(),
          last_error: null,
          updated_at: new Date().toISOString(),
        }),
      });
      await writeAudit(actorId, 'email.reconciled_sent', String(delivery.track_id), {
        delivery_id: delivery.id,
        student_code: delivery.student_code,
        idempotency_key: delivery.idempotency_key,
      });
      reconciledSent++;
    }
  }

  const queuedRows = (await dbRequest(
    `email_deliveries?status=eq.queued${trackFilter}&order=queued_at.asc`,
  )) as Array<Record<string, unknown>>;

  for (const d of queuedRows) {
    const [tracks, states, roster] = await Promise.all([
      dbRequest(`tracks?id=eq.${encodeURIComponent(String(d.track_id))}&limit=1`) as Promise<Array<Record<string, unknown>>>,
      dbRequest(
        `student_track_state?track_id=eq.${encodeURIComponent(String(d.track_id))}&period_id=eq.${encodeURIComponent(String(d.period_id))}&student_code=eq.${encodeURIComponent(String(d.student_code))}&limit=1`,
      ) as Promise<Array<Record<string, unknown>>>,
      dbRequest(`authorized_roster?student_code=eq.${encodeURIComponent(String(d.student_code))}&limit=1`) as Promise<Array<Record<string, unknown>>>,
    ]);

    const track = tracks[0];
    const st = states[0];
    const r = roster[0];

    if (
      d.email_kind === 'warning' &&
      (!track ||
        !st ||
        Number(st.absence_count) < Number(track.warning_threshold) ||
        Boolean(track.email_paused) ||
        st.track_status === 'dismissed')
    ) {
      await dbRequest(`email_deliveries?id=eq.${encodeURIComponent(String(d.id))}&status=eq.queued`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'withdrawn',
          withdrawn_reason: 'No longer qualifies on pre-send recheck',
          updated_at: new Date().toISOString(),
        }),
      });
      await writeAudit(actorId, 'email.withdrawn', String(d.track_id), {
        delivery_id: d.id,
        student_code: d.student_code,
        reason: 'No longer qualifies on pre-send recheck',
      });
      withdrawn++;
      continue;
    }

    if (d.email_kind === 'dismissal' && track?.email_paused) {
      continue;
    }

    const recipientEmail = r?.status === 'valid' && r?.email ? String(r.email) : String(d.recipient_email);
    if (dryRun) {
      dryRunPreview.push({
        id: d.id,
        track_id: d.track_id,
        student_code: d.student_code,
        email_kind: d.email_kind,
        recipient_email: recipientEmail,
        reply_to: track?.reply_to_email || '',
        subject: d.subject,
        text: d.body,
        idempotency_key: d.idempotency_key,
      });
      continue;
    }

    await dbRequest(`email_deliveries?id=eq.${encodeURIComponent(String(d.id))}&status=eq.queued`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: 'sending',
        recipient_email: recipientEmail,
        updated_at: new Date().toISOString(),
      }),
    });

    try {
      const result = await emailClient.send({
        to: recipientEmail,
        replyTo: String(track?.reply_to_email || ''),
        subject: String(d.subject),
        text: String(d.body),
        idempotencyKey: String(d.idempotency_key),
      });

      if (result.status === 'dry_run') {
        await dbRequest(`email_deliveries?id=eq.${encodeURIComponent(String(d.id))}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'queued', updated_at: new Date().toISOString() }),
        });
        dryRunPreview.push({
          id: d.id,
          track_id: d.track_id,
          student_code: d.student_code,
          email_kind: d.email_kind,
          recipient_email: result.to || recipientEmail,
          intended_to: result.intendedTo || recipientEmail,
          subject: d.subject,
          text: d.body,
          idempotency_key: d.idempotency_key,
        });
        continue;
      }

      await dbRequest(`email_deliveries?id=eq.${encodeURIComponent(String(d.id))}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'sent',
          provider_message_id: result.providerMessageId ?? null,
          sent_at: new Date().toISOString(),
          last_error: null,
          updated_at: new Date().toISOString(),
        }),
      });
      await writeAudit(actorId, 'email.sent', String(d.track_id), {
        delivery_id: d.id,
        student_code: d.student_code,
        email_kind: d.email_kind,
        recipient_email: recipientEmail,
        provider_message_id: result.providerMessageId ?? null,
      });
      sent++;
    } catch (err) {
      const isUncertain = Boolean((err as { uncertain?: boolean })?.uncertain);
      const errMsg = err instanceof Error ? err.message : 'Delivery failed';
      await dbRequest(`email_deliveries?id=eq.${encodeURIComponent(String(d.id))}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: isUncertain ? 'uncertain' : 'failed',
          last_error: errMsg,
          updated_at: new Date().toISOString(),
        }),
      });
      await writeAudit(actorId, isUncertain ? 'email.uncertain' : 'email.failed', String(d.track_id), {
        delivery_id: d.id,
        student_code: d.student_code,
        error: errMsg,
      });
      if (isUncertain) uncertain++;
      else failed++;
    }
  }

  return { reconciledSent, reconciledReset, sent, withdrawn, uncertain, failed, dryRunPreview };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const url = new URL(req.url);
    const pathname = url.pathname
      .replace(/^\/functions\/v1\/attendance-api(?=\/|$)/, '')
      .replace(/^\/attendance-api(?=\/|$)/, '') || '/';
    const method = req.method.toUpperCase();

    if (!pathname.startsWith('/api/')) {
      return jsonResponse({ error: 'Route not found' }, 404);
    }

    const user = await authenticateHubUser(req);
    const sheetsClient = createGoogleSheetsClient(Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON') || '');
    const emailClient = createEmailClient();

    if (method === 'GET' && pathname === '/api/me') {
      return jsonResponse({
        user: {
          user_id: user.user_id,
          email: user.email,
          display_name: user.display_name,
          role: user.role,
          is_operations: user.is_operations,
          has_staff_access: user.has_staff_access,
          assigned_tracks: user.assigned_tracks,
        },
      });
    }

    if (!user.has_staff_access) {
      throw new HttpError(
        403,
        'No staff access assigned. Ask Operations to assign you a track from GDG Hub.',
        'NO_STAFF_ACCESS',
      );
    }

    if (method === 'GET' && pathname === '/api/tracks') {
      const [period, tracks] = await Promise.all([getActivePeriod(), listTracksForUser(user)]);
      return jsonResponse({ period, tracks });
    }

    let match = pathname.match(/^\/api\/tracks\/([^/]+)\/attendance$/);
    if (method === 'GET' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const tracks = (await dbRequest(
        `tracks?id=eq.${encodeURIComponent(trackId)}&limit=1`,
      )) as Array<Record<string, unknown>>;
      if (!tracks[0]) {
        if (user.is_operations) throw new HttpError(404, 'Track not found');
        throw new HttpError(403, 'You do not have access to this track');
      }
      if (!userCanAccessTrack(user, tracks[0])) {
        throw new HttpError(403, 'You do not have access to this track');
      }

      const periodId = url.searchParams.get('periodId') || (await getActivePeriod()).id;
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();

      const [periods, sessions, stateRows, recordRows, rosterRows, deliveryRows, reviewRows, syncRuns, openIssues] =
        await Promise.all([
          dbRequest(`attendance_periods?id=eq.${encodeURIComponent(periodId)}&limit=1`) as Promise<Array<Record<string, unknown>>>,
          dbRequest(`track_sessions?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&order=col_index.asc`) as Promise<Array<Record<string, unknown>>>,
          dbRequest(`student_track_state?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&order=absence_count.desc,student_code.asc`) as Promise<Array<Record<string, unknown>>>,
          dbRequest(`attendance_records?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}`) as Promise<Array<Record<string, unknown>>>,
          dbRequest(`authorized_roster?select=student_code,email,status`) as Promise<Array<{ student_code: string; email: string | null; status: string }>>,
          dbRequest(`email_deliveries?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&email_kind=eq.warning&status=in.(queued,sending,uncertain,sent,suppressed_baseline)`) as Promise<Array<Record<string, unknown>>>,
          dbRequest(`dismissal_reviews?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&status=in.(in_review,deferred,approved)`) as Promise<Array<Record<string, unknown>>>,
          dbRequest(`sync_runs?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&order=started_at.desc&limit=10`) as Promise<Array<Record<string, unknown>>>,
          dbRequest(`roster_issues?track_id=eq.${encodeURIComponent(trackId)}&resolved=eq.false&order=created_at.desc`) as Promise<Array<Record<string, unknown>>>,
        ]);

      if (!periods[0]) throw new HttpError(404, 'Attendance period not found');

      const rosterByCode = new Map(rosterRows.map((r) => [r.student_code, r]));
      const warningByCode = new Map(deliveryRows.map((w) => [String(w.student_code), w]));
      const reviewByCode = new Map(reviewRows.map((dr) => [String(dr.student_code), dr]));
      const marksByCode = new Map<string, Record<string, { raw: unknown; normalized: unknown }>>();
      for (const rec of recordRows) {
        const code = String(rec.student_code);
        if (!marksByCode.has(code)) marksByCode.set(code, {});
        marksByCode.get(code)![String(rec.col_index)] = {
          raw: rec.raw_mark,
          normalized: rec.normalized_mark,
        };
      }

      const students = stateRows
        .filter((s) => !q || String(s.student_code || '').toLowerCase().includes(q) || String(s.full_name || '').toLowerCase().includes(q))
        .map((s) => {
          const code = String(s.student_code);
          const roster = rosterByCode.get(code) || null;
          const warn = warningByCode.get(code) || null;
          const dr = reviewByCode.get(code) || null;
          const base = {
            ...s,
            roster_status: roster?.status || null,
            warning_status: warn?.status || null,
            warning_sent_at: warn?.sent_at || null,
            dismissal_review_status: dr?.status || null,
            dismissal_review_id: dr?.id || null,
            marks: marksByCode.get(code) || {},
          };
          if (user.is_operations) {
            return { ...base, roster_email: roster?.email || null };
          }
          return {
            ...base,
            roster_matched: roster?.status === 'valid' && Boolean(roster?.email),
          };
        });

      return jsonResponse({
        track: tracks[0],
        period: periods[0],
        sessions,
        students,
        syncRuns,
        openIssues,
      });
    }

    // Operations-only endpoints below
    requireOperations(user);

    if (method === 'GET' && pathname === '/api/sheets/tabs') {
      if (!sheetsClient.isConfigured()) {
        throw new HttpError(503, 'Google Sheets service account is not configured');
      }
      const targetSpreadsheetId = String(url.searchParams.get('spreadsheetId') || DEFAULT_SPREADSHEET_ID).trim();
      const [rawTabs, existingTracks] = await Promise.all([
        sheetsClient.listTabs(targetSpreadsheetId),
        dbRequest('tracks?select=id,slug,name,spreadsheet_id,sheet_gid,enabled') as Promise<Array<Record<string, unknown>>>,
      ]);
      const byGid = new Map(existingTracks.map((t) => [`${t.spreadsheet_id}:${t.sheet_gid}`, t]));
      const tabs = rawTabs.map((tab: { sheetId: string; title: string; index: number }) => {
        const existing = byGid.get(`${targetSpreadsheetId}:${tab.sheetId}`) || null;
        return {
          ...tab,
          alreadyImported: Boolean(existing),
          track: existing ? { id: existing.id, slug: existing.slug, name: existing.name, enabled: existing.enabled } : null,
        };
      });
      return jsonResponse({ spreadsheetId: targetSpreadsheetId, tabs });
    }

    if (method === 'POST' && pathname === '/api/tracks') {
      const body = await req.json().catch(() => ({}));
      const cleanName = String(body.name ?? '').trim();
      const cleanGid = String(body.sheetGid ?? '').trim();
      const cleanSpreadsheet = String(body.spreadsheetId || DEFAULT_SPREADSHEET_ID).trim();
      if (!cleanName || cleanName.length > 80) throw new HttpError(400, 'Track name must be between 1 and 80 characters');
      if (!cleanGid) throw new HttpError(400, 'sheetGid is required');

      const existing = (await dbRequest('tracks?select=slug,name')) as Array<{ slug: string; name: string }>;
      if (existing.some((t) => t.name.toLowerCase() === cleanName.toLowerCase())) {
        throw new HttpError(409, `A track named "${cleanName}" already exists`);
      }
      const usedSlugs = new Set(existing.map((t) => t.slug));
      const baseSlug = slugify(cleanName);
      let candidateSlug = baseSlug;
      let suffix = 2;
      while (usedSlugs.has(candidateSlug)) candidateSlug = `${baseSlug}-${suffix++}`;

      const inserted = (await dbRequest('tracks', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          slug: candidateSlug,
          name: cleanName,
          spreadsheet_id: cleanSpreadsheet,
          sheet_gid: cleanGid,
          enabled: Boolean(body.enabled),
        }),
      })) as Array<Record<string, unknown>>;
      const track = inserted[0];
      await writeAudit(user.user_id, 'track.create', String(track.id), {
        name: track.name,
        slug: track.slug,
        sheet_gid: track.sheet_gid,
      });
      return jsonResponse({ track }, 201);
    }

    match = pathname.match(/^\/api\/tracks\/([^/]+)$/);
    if (method === 'PATCH' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const body = await req.json().catch(() => ({}));
      const aliases: Record<string, string> = {
        enabled: 'enabled',
        warning_threshold: 'warning_threshold',
        warningThreshold: 'warning_threshold',
        dismissal_threshold: 'dismissal_threshold',
        dismissalThreshold: 'dismissal_threshold',
        reply_to_email: 'reply_to_email',
        replyToEmail: 'reply_to_email',
        warning_subject_template: 'warning_subject_template',
        warningSubjectTemplate: 'warning_subject_template',
        warning_body_template: 'warning_body_template',
        warningBodyTemplate: 'warning_body_template',
        dismissal_subject_template: 'dismissal_subject_template',
        dismissalSubjectTemplate: 'dismissal_subject_template',
        dismissal_body_template: 'dismissal_body_template',
        dismissalBodyTemplate: 'dismissal_body_template',
        automation_enabled: 'automation_enabled',
        automationEnabled: 'automation_enabled',
        email_paused: 'email_paused',
        emailPaused: 'email_paused',
      };
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(body || {})) {
        if (aliases[k] && v !== undefined) patch[aliases[k]] = v;
      }
      if (Object.keys(patch).length === 0) throw new HttpError(400, 'No valid track fields supplied');

      const existing = ((await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}&limit=1`)) as Array<Record<string, unknown>>)[0];
      if (!existing) throw new HttpError(404, 'Track not found');

      const nextWarning = patch.warning_threshold !== undefined ? Number(patch.warning_threshold) : Number(existing.warning_threshold);
      const nextDismissal = patch.dismissal_threshold !== undefined
        ? (patch.dismissal_threshold === null || patch.dismissal_threshold === '' ? null : Number(patch.dismissal_threshold))
        : (existing.dismissal_threshold as number | null);

      if (!Number.isInteger(nextWarning) || nextWarning < 1 || nextWarning > 100) {
        throw new HttpError(400, 'warning_threshold must be an integer between 1 and 100');
      }
      if (nextDismissal !== null && (!Number.isInteger(nextDismissal) || nextDismissal < nextWarning)) {
        throw new HttpError(400, 'dismissal_threshold must be null or >= warning_threshold');
      }
      if (patch.warning_threshold !== undefined) patch.warning_threshold = nextWarning;
      if (patch.dismissal_threshold !== undefined) patch.dismissal_threshold = nextDismissal;
      if (patch.email_paused === false) patch.pause_reason = null;
      patch.updated_at = new Date().toISOString();

      const updated = (await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      })) as Array<Record<string, unknown>>;
      await writeAudit(user.user_id, 'track.update', trackId, { updated_fields: patch });
      return jsonResponse({ track: updated[0] });
    }

    match = pathname.match(/^\/api\/tracks\/([^/]+)\/sync$/);
    if (method === 'POST' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const body = await req.json().catch(() => ({}));
      const track = ((await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}&limit=1`)) as Array<Record<string, unknown>>)[0];
      if (!track) throw new HttpError(404, 'Track not found');

      const period = await getActivePeriod();
      const effectiveSource = body.source === 'csv' || body.csvText != null ? 'csv' : 'google_sheets';
      const dryRun = Boolean(body.dryRun);
      const dispatchEmails = body.dispatchEmails !== false;

      let grid: string[][];
      if (effectiveSource === 'csv') {
        grid = parseCsvGrid(String(body.csvText ?? ''));
      } else {
        if (!sheetsClient.isConfigured()) {
          throw new HttpError(503, 'Google Sheets client is not configured');
        }
        const fetched = await sheetsClient.fetchTabGrid(String(track.spreadsheet_id), String(track.sheet_gid));
        grid = fetched.grid;
      }

      const parsed = parseTrackGrid(grid);
      if (!parsed.ok) {
        const layoutErrors = parsed.layoutErrors?.length ? parsed.layoutErrors : ['Invalid sheet layout'];
        const pauseReason = layoutErrors.join('; ');
        await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ email_paused: true, pause_reason: pauseReason, updated_at: new Date().toISOString() }),
        });
        const runRes = (await dbRequest('sync_runs', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            track_id: trackId,
            period_id: period.id,
            source: effectiveSource,
            status: 'paused_layout_error',
            dry_run: dryRun,
            layout_errors: layoutErrors,
            triggered_by: user.user_id,
          }),
        })) as Array<{ id: string }>;
        await ensureOpenIssue({ trackId, periodId: period.id, issueType: 'layout_error', details: pauseReason });
        await writeAudit(user.user_id, 'track.layout_paused', trackId, { source: effectiveSource, layout_errors: layoutErrors });
        return jsonResponse({
          ok: false,
          status: 'paused_layout_error',
          syncRunId: runRes[0]?.id,
          trackId,
          periodId: period.id,
          layoutErrors,
        });
      }

      await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          email_paused: false,
          pause_reason: null,
          last_synced_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }),
      });
      await dbRequest(
        `roster_issues?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}&resolved=eq.false&issue_type=eq.layout_error`,
        {
          method: 'PATCH',
          body: JSON.stringify({ resolved: true, resolved_by: user.user_id, resolved_at: new Date().toISOString() }),
        },
      );

      await dbRequest(
        `track_sessions?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}`,
        { method: 'DELETE' },
      );
      if (parsed.sessions.length > 0) {
        await dbRequest('track_sessions', {
          method: 'POST',
          body: JSON.stringify(
            parsed.sessions.map((s: Record<string, unknown>) => ({
              track_id: trackId,
              period_id: period.id,
              col_index: Number(s.col_index),
              title: String(s.title || '').trim() || `Session ${s.col_index}`,
              session_date: String(s.session_date || '').trim(),
              state: s.state,
            })),
          ),
        });
      }

      for (const dup of parsed.duplicateSheetIds || []) {
        const rowsLabel = Array.isArray(dup.rows) && dup.rows.length > 0 ? ` (rows ${dup.rows.join(', ')})` : '';
        await ensureOpenIssue({
          trackId,
          periodId: period.id,
          studentCode: String(dup.student_code || ''),
          issueType: 'duplicate_sheet_id',
          details: `Duplicate Student ID "${dup.student_code}" found in attendance sheet${rowsLabel}`,
        });
      }

      await dbRequest(
        `attendance_records?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}`,
        { method: 'DELETE' },
      );

      const existingStates = (await dbRequest(
        `student_track_state?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}&select=student_code,track_status`,
      )) as Array<{ student_code: string; track_status: string }>;
      const statusByCode = new Map(existingStates.map((s) => [s.student_code, s.track_status]));

      const allRecords: Array<Record<string, unknown>> = [];
      const stateUpserts: Array<Record<string, unknown>> = [];

      for (const student of parsed.students || []) {
        const code = String(student.student_code || '').trim();
        if (!code) continue;
        const marksArr = Array.isArray(student.marks) ? student.marks : [];
        for (const s of parsed.sessions) {
          const found = marksArr.find((m: { col_index: number }) => Number(m.col_index) === Number(s.col_index));
          const rawMark = String(found?.raw_mark ?? '');
          allRecords.push({
            track_id: trackId,
            period_id: period.id,
            student_code: code,
            col_index: Number(s.col_index),
            raw_mark: rawMark,
            normalized_mark: normalizeMark(rawMark),
          });
        }
        const ev = evaluateStudentAttendance(parsed.sessions, marksArr);
        stateUpserts.push({
          track_id: trackId,
          period_id: period.id,
          student_code: code,
          full_name: String(student.full_name || code).trim() || code,
          absence_count: ev.absence_count,
          held_sessions_count: ev.held_sessions_count,
          present_count: ev.present_count,
          late_count: ev.late_count,
          excused_count: ev.excused_count,
          missing_count: ev.missing_count,
          missed_sessions: ev.missed_sessions,
          missing_records: ev.missing_records,
          anomalies: ev.anomalies,
          track_status: statusByCode.get(code) || 'active',
          updated_at: new Date().toISOString(),
        });
      }

      for (let i = 0; i < allRecords.length; i += 500) {
        await dbRequest('attendance_records', {
          method: 'POST',
          body: JSON.stringify(allRecords.slice(i, i + 500)),
        });
      }
      for (let i = 0; i < stateUpserts.length; i += 250) {
        await dbRequest('student_track_state?on_conflict=track_id,period_id,student_code', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates' },
          body: JSON.stringify(stateUpserts.slice(i, i + 250)),
        });
      }

      // Withdraw queued warnings below warning_threshold
      const absByCode = new Map(stateUpserts.map((s) => [String(s.student_code), Number(s.absence_count)]));
      const queuedWarns = (await dbRequest(
        `email_deliveries?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}&email_kind=eq.warning&status=eq.queued&select=id,student_code`,
      )) as Array<{ id: string; student_code: string }>;
      let warningsWithdrawn = 0;
      for (const w of queuedWarns) {
        if ((absByCode.get(w.student_code) ?? 0) < Number(track.warning_threshold)) {
          await dbRequest(`email_deliveries?id=eq.${encodeURIComponent(w.id)}&status=eq.queued`, {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'withdrawn',
              withdrawn_reason: 'Recalculated below warning threshold',
              updated_at: new Date().toISOString(),
            }),
          });
          warningsWithdrawn++;
        }
      }

      // Withdraw in_review dismissals if threshold removed or student fell below threshold
      const openInReview = (await dbRequest(
        `dismissal_reviews?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}&status=eq.in_review&select=id,student_code`,
      )) as Array<{ id: string; student_code: string }>;
      for (const rev of openInReview) {
        const dropBelow = track.dismissal_threshold == null || (absByCode.get(rev.student_code) ?? 0) < Number(track.dismissal_threshold);
        if (dropBelow) {
          await dbRequest(`dismissal_reviews?id=eq.${encodeURIComponent(rev.id)}&status=eq.in_review`, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'withdrawn', updated_at: new Date().toISOString() }),
          });
        }
      }

      const rosterRows = (await dbRequest('authorized_roster')) as Array<Record<string, unknown>>;
      const rosterByCode = new Map(rosterRows.map((r) => [String(r.student_code), r]));

      if (!track.first_import_reviewed) {
        await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ first_import_completed: true, updated_at: new Date().toISOString() }),
        });
        const firstImportPreview = stateUpserts
          .filter((st) => Number(st.absence_count) >= Number(track.warning_threshold))
          .map((st) => {
            const r = rosterByCode.get(String(st.student_code)) || null;
            const matched = Boolean(r && r.status === 'valid' && r.email);
            return {
              student_code: st.student_code,
              full_name: st.full_name,
              absence_count: st.absence_count,
              missed_sessions: st.missed_sessions,
              roster_matched: matched,
              roster_status: r?.status || 'missing',
              recipient_email: matched ? r!.email : null,
            };
          });
        const runRes = (await dbRequest('sync_runs', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            track_id: trackId,
            period_id: period.id,
            source: effectiveSource,
            status: 'completed',
            dry_run: dryRun,
            sessions_count: parsed.sessions.length,
            students_count: stateUpserts.length,
            warnings_withdrawn: warningsWithdrawn,
            triggered_by: user.user_id,
          }),
        })) as Array<{ id: string }>;
        await writeAudit(user.user_id, 'track.sync', trackId, {
          source: effectiveSource,
          first_import_pending_review: true,
          sessions_count: parsed.sessions.length,
          students_count: stateUpserts.length,
        });
        return jsonResponse({
          ok: true,
          status: 'completed',
          syncRunId: runRes[0]?.id,
          trackId,
          periodId: period.id,
          firstImportPendingReview: true,
          firstImportPreview,
          sessionsCount: parsed.sessions.length,
          studentsCount: stateUpserts.length,
          warningsQueued: 0,
          warningsWithdrawn,
        });
      }

      let warningsQueued = 0;
      let dismissalReviewsOpened = 0;
      if (track.first_import_reviewed && track.automation_enabled) {
        const [sentWarnings, openReviews] = await Promise.all([
          dbRequest(
            `email_deliveries?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}&email_kind=eq.warning&status=eq.sent&select=id,student_code,absence_count_at_queue,sent_at`,
          ) as Promise<Array<Record<string, unknown>>>,
          dbRequest(
            `dismissal_reviews?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}&status=in.(in_review,deferred,approved)&select=student_code`,
          ) as Promise<Array<{ student_code: string }>>,
        ]);
        const sentWarnByCode = new Map(sentWarnings.map((w) => [String(w.student_code), w]));
        const openReviewCodes = new Set(openReviews.map((r) => r.student_code));

        for (const st of stateUpserts) {
          if (st.track_status !== 'active') continue;
          const code = String(st.student_code);
          if (Number(st.absence_count) >= Number(track.warning_threshold)) {
            const qRes = await queueWarningDelivery(track, period.id, st, rosterByCode.get(code) || null);
            if (qRes.queued) warningsQueued++;
          }
          if (track.dismissal_threshold != null && Number(st.absence_count) >= Number(track.dismissal_threshold)) {
            const sw = sentWarnByCode.get(code);
            if (sw && Number(st.absence_count) > Number(sw.absence_count_at_queue) && !openReviewCodes.has(code)) {
              const revInserted = (await dbRequest('dismissal_reviews', {
                method: 'POST',
                headers: { Prefer: 'return=representation' },
                body: JSON.stringify({
                  track_id: trackId,
                  period_id: period.id,
                  student_code: code,
                  warning_delivery_id: sw.id,
                  warning_sent_at: sw.sent_at,
                  absence_count_at_open: st.absence_count,
                  missed_sessions_snapshot: st.missed_sessions || [],
                  status: 'in_review',
                }),
              }).catch(() => [])) as Array<{ id: string }>;
              if (revInserted[0]) {
                openReviewCodes.add(code);
                dismissalReviewsOpened++;
              }
            }
          }
        }
      }

      const runRes = (await dbRequest('sync_runs', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          track_id: trackId,
          period_id: period.id,
          source: effectiveSource,
          status: 'completed',
          dry_run: dryRun,
          sessions_count: parsed.sessions.length,
          students_count: stateUpserts.length,
          warnings_queued: warningsQueued,
          warnings_withdrawn: warningsWithdrawn,
          triggered_by: user.user_id,
        }),
      })) as Array<{ id: string }>;

      await writeAudit(user.user_id, 'track.sync', trackId, {
        source: effectiveSource,
        dry_run: dryRun,
        sessions_count: parsed.sessions.length,
        students_count: stateUpserts.length,
        warnings_queued: warningsQueued,
        warnings_withdrawn: warningsWithdrawn,
        dismissal_reviews_opened: dismissalReviewsOpened,
      });

      const baseResult = {
        ok: true,
        status: 'completed',
        syncRunId: runRes[0]?.id,
        trackId,
        periodId: period.id,
        firstImportPendingReview: false,
        sessionsCount: parsed.sessions.length,
        studentsCount: stateUpserts.length,
        warningsQueued,
        warningsWithdrawn,
        dismissalReviewsOpened,
      };

      if (dryRun) {
        const dispatchRes = await dispatchQueue({ trackId, dryRun: true, actorId: user.user_id, emailClient });
        return jsonResponse({ ...baseResult, dryRun: true, dryRunPreview: dispatchRes.dryRunPreview });
      }
      if (dispatchEmails) {
        const dispatchRes = await dispatchQueue({ trackId, dryRun: false, actorId: user.user_id, emailClient });
        if (dispatchRes.sent > 0 && baseResult.syncRunId) {
          await dbRequest(`sync_runs?id=eq.${encodeURIComponent(baseResult.syncRunId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ warnings_sent: dispatchRes.sent }),
          });
        }
        return jsonResponse({ ...baseResult, dispatch: dispatchRes });
      }
      return jsonResponse(baseResult);
    }

    match = pathname.match(/^\/api\/tracks\/([^/]+)\/first-import-decision$/);
    if (method === 'POST' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const body = await req.json().catch(() => ({}));
      const action = body.action;
      if (action !== 'send_historical' && action !== 'skip_baseline') {
        throw new HttpError(400, 'action must be "send_historical" or "skip_baseline"');
      }

      const track = ((await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}&limit=1`)) as Array<Record<string, unknown>>)[0];
      if (!track) throw new HttpError(404, 'Track not found');
      const period = await getActivePeriod();
      const codeFilter = Array.isArray(body.studentCodes) && body.studentCodes.length > 0
        ? new Set(body.studentCodes.map((c: unknown) => String(c).trim()).filter(Boolean))
        : null;

      const [states, rosterRows] = await Promise.all([
        dbRequest(
          `student_track_state?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}&track_status=eq.active&absence_count=gte.${encodeURIComponent(String(track.warning_threshold))}`,
        ) as Promise<Array<Record<string, unknown>>>,
        dbRequest('authorized_roster') as Promise<Array<Record<string, unknown>>>,
      ]);
      const rosterByCode = new Map(rosterRows.map((r) => [String(r.student_code), r]));

      let affectedCount = 0;
      for (const st of states) {
        const code = String(st.student_code);
        if (codeFilter && !codeFilter.has(code)) continue;
        const r = rosterByCode.get(code) || null;
        if (action === 'send_historical') {
          const qRes = await queueWarningDelivery(track, period.id, st, r);
          if (qRes.queued) affectedCount++;
        } else {
          const idempotencyKey = await nextIdempotencyKey(trackId, period.id, code, 'warning');
          const supRes = (await dbRequest('email_deliveries', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              track_id: trackId,
              period_id: period.id,
              student_code: code,
              email_kind: 'warning',
              recipient_email: String(r?.email || ''),
              idempotency_key: idempotencyKey,
              absence_count_at_queue: Number(st.absence_count || 0),
              missed_sessions_snapshot: st.missed_sessions || [],
              subject: '[Baseline suppressed]',
              body: '',
              status: 'suppressed_baseline',
            }),
          }).catch(() => [])) as Array<{ id: string }>;
          if (supRes[0]) affectedCount++;
        }
      }

      const enableAutomation = Boolean(body.enableAutomation);
      await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          first_import_reviewed: true,
          first_import_completed: true,
          automation_enabled: enableAutomation,
          updated_at: new Date().toISOString(),
        }),
      });
      await writeAudit(user.user_id, 'track.first_import_decision', trackId, {
        decision: action,
        enable_automation: enableAutomation,
        affected_count: affectedCount,
      });

      const base = { ok: true, trackId, action, affectedCount, automationEnabled: enableAutomation };
      if (action === 'send_historical') {
        const dispatchRes = await dispatchQueue({ trackId, dryRun: Boolean(body.dryRun), actorId: user.user_id, emailClient });
        return jsonResponse(body.dryRun ? { ...base, dryRun: true, dryRunPreview: dispatchRes.dryRunPreview } : { ...base, dispatch: dispatchRes });
      }
      return jsonResponse(base);
    }

    if (method === 'GET' && pathname === '/api/roster') {
      const [roster, issues, tracks] = await Promise.all([
        dbRequest('authorized_roster?order=student_code.asc') as Promise<Array<Record<string, unknown>>>,
        dbRequest('roster_issues?order=resolved.asc,created_at.desc') as Promise<Array<Record<string, unknown>>>,
        dbRequest('tracks?select=id,name') as Promise<Array<{ id: string; name: string }>>,
      ]);
      const nameById = new Map(tracks.map((t) => [t.id, t.name]));
      return jsonResponse({
        roster,
        issues: issues.map((iss) => ({ ...iss, track_name: iss.track_id ? nameById.get(String(iss.track_id)) || null : null })),
      });
    }

    if (method === 'POST' && pathname === '/api/roster/preview') {
      const body = await req.json().catch(() => ({}));
      return jsonResponse(parseAuthorizedRosterCsv(String(body.csvText ?? body.csv ?? '')));
    }

    if (method === 'POST' && pathname === '/api/roster/import') {
      const body = await req.json().catch(() => ({}));
      const fileName = String(body.fileName || 'roster.csv');
      const parsed = parseAuthorizedRosterCsv(String(body.csvText ?? body.csv ?? ''));

      await dbRequest(
        'roster_issues?track_id=is.null&resolved=eq.false&issue_type=in.(missing_email,duplicate_id,conflicting_match)',
        {
          method: 'PATCH',
          body: JSON.stringify({ resolved: true, resolved_by: user.user_id, resolved_at: new Date().toISOString() }),
        },
      );

      let upsertedCount = 0;
      const validUpserts: Array<Record<string, unknown>> = [];
      const resolvedCodes: string[] = [];
      for (const row of parsed.rows || []) {
        const code = String(row.student_code || '').trim();
        const name = String(row.full_name || '').trim();
        const email = row.email ? String(row.email).trim() : null;
        if (row.status === 'invalid' || !STUDENT_CODE_RE.test(code) || !name) {
          await ensureOpenIssue({
            studentCode: code,
            fullName: name,
            issueType: 'conflicting_match',
            details: row.conflict_details || `Invalid roster row for "${code}"`,
          });
          continue;
        }
        const status = row.status === 'duplicate' ? 'conflicting' : row.status;
        validUpserts.push({
          student_code: code,
          full_name: name,
          email,
          email_verified: Boolean(email),
          status,
          conflict_details: row.conflict_details || null,
          source_file: fileName,
          updated_at: new Date().toISOString(),
        });
        upsertedCount++;
        if (status === 'valid' && email) resolvedCodes.push(code);
      }

      for (let i = 0; i < validUpserts.length; i += 250) {
        await dbRequest('authorized_roster?on_conflict=student_code', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates' },
          body: JSON.stringify(validUpserts.slice(i, i + 250)),
        });
      }
      if (resolvedCodes.length > 0) {
        await dbRequest(
          `roster_issues?resolved=eq.false&student_code=in.(${resolvedCodes.map((c) => encodeURIComponent(c)).join(',')})&issue_type=in.(missing_email,conflicting_match)`,
          {
            method: 'PATCH',
            body: JSON.stringify({ resolved: true, resolved_by: user.user_id, resolved_at: new Date().toISOString() }),
          },
        ).catch(() => {});
      }
      for (const issue of parsed.issues || []) {
        await ensureOpenIssue({
          studentCode: String(issue.student_code || ''),
          fullName: String(issue.full_name || ''),
          issueType: issue.issue_type,
          details: String(issue.details || issue.issue_type),
        });
      }
      await writeAudit(user.user_id, 'roster.import', null, {
        file_name: fileName,
        upserted_count: upsertedCount,
        issues_count: parsed.issues?.length || 0,
      });
      return jsonResponse({ fileName, upsertedCount, rows: parsed.rows, issues: parsed.issues, counts: parsed.counts });
    }

    match = pathname.match(/^\/api\/roster\/issues\/([^/]+)\/resolve$/);
    if (method === 'POST' && match) {
      const issueId = assertUuid(match[1], 'issue ID');
      const body = await req.json().catch(() => ({}));
      const cleanEmail = String(body.email ?? '').trim();
      if (!EMAIL_RE.test(cleanEmail)) throw new HttpError(400, 'A valid email address is required');
      const issue = ((await dbRequest(`roster_issues?id=eq.${encodeURIComponent(issueId)}&limit=1`)) as Array<Record<string, unknown>>)[0];
      if (!issue) throw new HttpError(404, 'Roster issue not found');
      const code = String(body.studentCode ?? issue.student_code ?? '').trim();
      const name = String(body.fullName ?? issue.full_name ?? '').trim();
      if (!STUDENT_CODE_RE.test(code)) throw new HttpError(400, 'Invalid studentCode format');
      if (!name || name.length > 120) throw new HttpError(400, 'fullName is required (1-120 chars)');

      await dbRequest('authorized_roster?on_conflict=student_code', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          student_code: code,
          full_name: name,
          email: cleanEmail,
          email_verified: true,
          status: 'valid',
          conflict_details: null,
          source_file: 'manual_resolution',
          updated_at: new Date().toISOString(),
        }),
      });
      await dbRequest(`roster_issues?id=eq.${encodeURIComponent(issueId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ resolved: true, resolved_by: user.user_id, resolved_at: new Date().toISOString() }),
      });
      await writeAudit(user.user_id, 'roster.resolve', (issue.track_id as string | null) || null, {
        issue_id: issueId,
        student_code: code,
        email: cleanEmail,
      });
      return jsonResponse({ resolved: true, issueId, studentCode: code, fullName: name, email: cleanEmail });
    }

    match = pathname.match(/^\/api\/tracks\/([^/]+)\/deliveries$/);
    if (method === 'GET' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const [deliveries, roster] = await Promise.all([
        dbRequest(`email_deliveries?track_id=eq.${encodeURIComponent(trackId)}&order=queued_at.desc`) as Promise<Array<Record<string, unknown>>>,
        dbRequest('authorized_roster?select=student_code,full_name') as Promise<Array<{ student_code: string; full_name: string }>>,
      ]);
      const names = new Map(roster.map((r) => [r.student_code, r.full_name]));
      return jsonResponse({
        deliveries: deliveries.map((d) => ({
          ...d,
          full_name: names.get(String(d.student_code)) || d.student_code,
        })),
      });
    }

    match = pathname.match(/^\/api\/tracks\/([^/]+)\/deliveries\/dispatch$/);
    if (method === 'POST' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const body = await req.json().catch(() => ({}));
      const res = await dispatchQueue({ trackId, dryRun: Boolean(body.dryRun), actorId: user.user_id, emailClient });
      return jsonResponse(res);
    }

    match = pathname.match(/^\/api\/tracks\/([^/]+)\/dismissals$/);
    if (method === 'GET' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const period = await getActivePeriod();
      const [reviews, states, roster, staff] = await Promise.all([
        dbRequest(`dismissal_reviews?track_id=eq.${encodeURIComponent(trackId)}&order=created_at.desc`) as Promise<Array<Record<string, unknown>>>,
        dbRequest(`student_track_state?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(period.id)}`) as Promise<Array<Record<string, unknown>>>,
        dbRequest('authorized_roster?select=student_code,email') as Promise<Array<{ student_code: string; email: string | null }>>,
        dbRequest('staff?select=user_id,display_name') as Promise<Array<{ user_id: string; display_name: string }>>,
      ]);
      const stMap = new Map(states.map((s) => [String(s.student_code), s]));
      const rMap = new Map(roster.map((r) => [r.student_code, r.email]));
      const staffMap = new Map(staff.map((s) => [s.user_id, s.display_name]));
      return jsonResponse({
        reviews: reviews.map((rev) => {
          const st = stMap.get(String(rev.student_code));
          return {
            ...rev,
            full_name: st?.full_name || rev.student_code,
            current_absence_count: st?.absence_count ?? rev.absence_count_at_open,
            track_status: st?.track_status || 'active',
            roster_email: rMap.get(String(rev.student_code)) || null,
            decided_by_name: rev.decided_by ? staffMap.get(String(rev.decided_by)) || null : null,
          };
        }),
      });
    }

    match = pathname.match(/^\/api\/dismissals\/([^/]+)\/decide$/);
    if (method === 'POST' && match) {
      const reviewId = assertUuid(match[1], 'review ID');
      const body = await req.json().catch(() => ({}));
      const decision = String(body.decision || '');
      const cleanNote = String(body.note ?? '').trim();
      const dryRun = Boolean(body.dryRun);
      if (!['approve', 'defer', 'dismiss'].includes(decision)) {
        throw new HttpError(400, 'decision must be "approve", "defer", or "dismiss"');
      }
      if (!cleanNote) throw new HttpError(400, 'A non-empty decision note is required');

      const review = ((await dbRequest(`dismissal_reviews?id=eq.${encodeURIComponent(reviewId)}&limit=1`)) as Array<Record<string, unknown>>)[0];
      if (!review) throw new HttpError(404, 'Dismissal review not found');
      if (review.status !== 'in_review' && review.status !== 'deferred') {
        throw new HttpError(409, `Dismissal review is already "${review.status}"`);
      }

      const trackId = String(review.track_id);
      const periodId = String(review.period_id);
      const studentCode = String(review.student_code);

      if (decision === 'defer' || decision === 'dismiss') {
        const nextStatus = decision === 'defer' ? 'deferred' : 'review_dismissed';
        await dbRequest(`dismissal_reviews?id=eq.${encodeURIComponent(reviewId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: nextStatus,
            decided_by: user.user_id,
            decided_at: new Date().toISOString(),
            decision_note: cleanNote,
            updated_at: new Date().toISOString(),
          }),
        });
        await writeAudit(user.user_id, `dismissal.${decision}`, trackId, { review_id: reviewId, student_code: studentCode, note: cleanNote });
        return jsonResponse({ ok: true, reviewId, trackId, decision, status: nextStatus });
      }

      await dbRequest(`dismissal_reviews?id=eq.${encodeURIComponent(reviewId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'approved',
          decided_by: user.user_id,
          decided_at: new Date().toISOString(),
          decision_note: cleanNote,
          updated_at: new Date().toISOString(),
        }),
      });
      const updatedStates = (await dbRequest(
        `student_track_state?track_id=eq.${encodeURIComponent(trackId)}&period_id=eq.${encodeURIComponent(periodId)}&student_code=eq.${encodeURIComponent(studentCode)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            track_status: 'dismissed',
            dismissed_at: new Date().toISOString(),
            dismissed_by: user.user_id,
            updated_at: new Date().toISOString(),
          }),
        },
      )) as Array<Record<string, unknown>>;
      const studentState = updatedStates[0];
      const track = ((await dbRequest(`tracks?id=eq.${encodeURIComponent(trackId)}&limit=1`)) as Array<Record<string, unknown>>)[0];
      const rosterEntry = ((await dbRequest(`authorized_roster?student_code=eq.${encodeURIComponent(studentCode)}&limit=1`)) as Array<Record<string, unknown>>)[0];

      let queuedDeliveryId: string | null = null;
      if (studentState && rosterEntry && rosterEntry.status === 'valid' && rosterEntry.email) {
        const { subject, text } = buildDismissalEmail(track, studentState);
        const idempotencyKey = await nextIdempotencyKey(trackId, periodId, studentCode, 'dismissal');
        const inserted = (await dbRequest('email_deliveries', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            track_id: trackId,
            period_id: periodId,
            student_code: studentCode,
            email_kind: 'dismissal',
            recipient_email: rosterEntry.email,
            idempotency_key: idempotencyKey,
            absence_count_at_queue: Number(studentState.absence_count || 0),
            missed_sessions_snapshot: studentState.missed_sessions || [],
            subject,
            body: text,
            status: 'queued',
          }),
        }).catch(() => [])) as Array<{ id: string }>;
        queuedDeliveryId = inserted[0]?.id || null;
      } else {
        await ensureOpenIssue({
          trackId,
          periodId,
          studentCode,
          fullName: String(studentState?.full_name || ''),
          issueType: rosterEntry?.status === 'conflicting' ? 'conflicting_match' : 'missing_email',
          details: `Approved dismissal for ${studentCode}, but no valid email is available in authorized_roster`,
        });
      }

      await writeAudit(user.user_id, 'dismissal.approve', trackId, {
        review_id: reviewId,
        student_code: studentCode,
        note: cleanNote,
        queued_delivery_id: queuedDeliveryId,
      });
      const dispatchRes = await dispatchQueue({ trackId, dryRun, actorId: user.user_id, emailClient });
      return jsonResponse({
        ok: true,
        reviewId,
        trackId,
        decision,
        status: 'approved',
        queuedDeliveryId,
        ...(dryRun ? { dryRun: true, dryRunPreview: dispatchRes.dryRunPreview } : { dispatch: dispatchRes }),
      });
    }

    match = pathname.match(/^\/api\/tracks\/([^/]+)\/audit$/);
    if (method === 'GET' && match) {
      const trackId = assertUuid(match[1], 'track ID');
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 500));
      const [logs, staff] = await Promise.all([
        dbRequest(`audit_log?track_id=eq.${encodeURIComponent(trackId)}&order=created_at.desc,id.desc&limit=${limit}`) as Promise<Array<Record<string, unknown>>>,
        dbRequest('staff?select=user_id,email,display_name') as Promise<Array<{ user_id: string; email: string; display_name: string }>>,
      ]);
      const staffMap = new Map(staff.map((s) => [s.user_id, s]));
      return jsonResponse({
        logs: logs.map((entry) => {
          const st = entry.actor ? staffMap.get(String(entry.actor)) : null;
          return {
            ...entry,
            actor_email: st?.email || null,
            actor_name: st?.display_name || null,
          };
        }),
      });
    }

    return jsonResponse({ error: 'Route not found' }, 404);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse(
        { error: err.message, ...(err.code ? { code: err.code } : {}) },
        err.statusCode,
      );
    }
    const msg = err instanceof Error ? err.message : 'Internal server error';
    return jsonResponse({ error: msg }, 500);
  }
});
