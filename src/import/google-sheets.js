import { createSign } from 'node:crypto';

const SHEETS_READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * Parses service account JSON from either a plain object, JSON string, or base64-encoded JSON string.
 * @param {string | Record<string, unknown> | null | undefined} input
 * @returns {{ client_email: string, private_key: string, token_uri: string } | null}
 */
function parseServiceAccount(input) {
  if (!input) return null;

  let parsed = null;
  if (typeof input === 'object') {
    parsed = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      try {
        parsed = JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
      } catch {
        return null;
      }
    }
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const privateKeyRaw = typeof parsed.private_key === 'string' ? parsed.private_key : '';
  const privateKey = privateKeyRaw.replace(/\\n/g, '\n').trim();
  const tokenUri = typeof parsed.token_uri === 'string' && parsed.token_uri.trim()
    ? parsed.token_uri.trim()
    : DEFAULT_TOKEN_URI;

  if (!clientEmail || !privateKey) return null;
  return { client_email: clientEmail, private_key: privateKey, token_uri: tokenUri };
}

function base64UrlEncode(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return buf.toString('base64url');
}

/**
 * Extracts a descriptive message from an HTTP error response.
 * @param {Response} res
 * @returns {Promise<string>}
 */
async function readApiError(res) {
  const text = await res.text().catch(() => '');
  if (!text) return `HTTP ${res.status} ${res.statusText || ''}`.trim();
  try {
    const json = JSON.parse(text);
    const msg = json?.error?.message || json?.error_description || json?.error;
    if (msg) return `HTTP ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`;
  } catch {
    // Fall through to raw text snippet.
  }
  return `HTTP ${res.status}: ${text.slice(0, 300)}`;
}

/**
 * Creates a read-only Google Sheets API v4 client authenticated with a service account JWT.
 * @param {{ serviceAccountJson?: string | Record<string, unknown> | null, fetchImpl?: typeof globalThis.fetch }} [options]
 */
export function createGoogleSheetsClient({ serviceAccountJson, fetchImpl = globalThis.fetch } = {}) {
  const creds = parseServiceAccount(serviceAccountJson);
  let cachedToken = null;
  let expiresAtMs = 0;
  let inflightTokenPromise = null;

  function isConfigured() {
    return creds !== null;
  }

  function assertConfigured() {
    if (!creds) {
      throw new Error(
        'Google Sheets credentials are missing or invalid. Configure a valid service account JSON with client_email and private_key.',
      );
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('No fetch implementation available for Google Sheets client.');
    }
  }

  async function mintAccessToken() {
    assertConfigured();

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
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = base64UrlEncode(signer.sign(creds.private_key));
    const assertion = `${signingInput}.${signature}`;

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString();

    const res = await fetchImpl(creds.token_uri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    if (!res.ok) {
      throw new Error(`Failed to obtain Google OAuth2 access token (${await readApiError(res)}).`);
    }

    const data = await res.json();
    if (!data?.access_token) {
      throw new Error('Google OAuth2 token response did not include an access_token.');
    }

    const ttlMs = Math.max(60, Number(data.expires_in) || 3600) * 1000;
    cachedToken = data.access_token;
    expiresAtMs = Date.now() + ttlMs - 60_000;
    return cachedToken;
  }

  async function getAccessToken() {
    if (cachedToken && Date.now() < expiresAtMs) {
      return cachedToken;
    }
    if (!inflightTokenPromise) {
      inflightTokenPromise = mintAccessToken().finally(() => {
        inflightTokenPromise = null;
      });
    }
    return inflightTokenPromise;
  }

  /**
   * Lists all sheet tabs in a Google Spreadsheet.
   * @param {string} spreadsheetId
   * @returns {Promise<Array<{ sheetId: string, title: string, index: number }>>}
   */
  async function listTabs(spreadsheetId) {
    assertConfigured();
    const id = String(spreadsheetId ?? '').trim();
    if (!id) throw new Error('spreadsheetId is required to list Google Sheet tabs.');

    const token = await getAccessToken();
    const url = `${SHEETS_API_BASE}/${encodeURIComponent(id)}?fields=sheets.properties(sheetId,title,index)`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(`Failed to list tabs for spreadsheet "${id}" (${await readApiError(res)}).`);
    }

    const data = await res.json();
    const sheets = Array.isArray(data?.sheets) ? data.sheets : [];
    return sheets.map((sheet) => ({
      sheetId: String(sheet?.properties?.sheetId ?? ''),
      title: String(sheet?.properties?.title ?? ''),
      index: Number(sheet?.properties?.index ?? 0),
    }));
  }

  /**
   * Fetches a single tab's FORMATTED_VALUE grid by numeric/string sheet GID.
   * @param {string} spreadsheetId
   * @param {string | number} sheetGid
   * @returns {Promise<{ title: string, grid: string[][] }>}
   */
  async function fetchTabGrid(spreadsheetId, sheetGid) {
    assertConfigured();
    const id = String(spreadsheetId ?? '').trim();
    const targetGid = String(sheetGid ?? '').trim();
    if (!id) throw new Error('spreadsheetId is required to fetch a Google Sheet tab.');
    if (!targetGid) throw new Error('sheetGid is required to fetch a Google Sheet tab.');

    const tabs = await listTabs(id);
    const tab = tabs.find((t) => t.sheetId === targetGid);
    if (!tab) {
      throw new Error(`Tab with sheetId "${targetGid}" was not found in spreadsheet "${id}".`);
    }

    const escapedTitle = tab.title.replace(/'/g, "''");
    const encodedRange = encodeURIComponent(`'${escapedTitle}'`);
    const token = await getAccessToken();
    const url = `${SHEETS_API_BASE}/${encodeURIComponent(id)}/values/${encodedRange}?valueRenderOption=FORMATTED_VALUE`;

    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(`Failed to fetch grid for tab "${tab.title}" (${await readApiError(res)}).`);
    }

    const data = await res.json();
    const rawValues = Array.isArray(data?.values) ? data.values : [];
    const grid = rawValues.map((row) =>
      Array.isArray(row) ? row.map((cell) => (cell === null || cell === undefined ? '' : String(cell))) : [],
    );

    return { title: tab.title, grid };
  }

  return {
    isConfigured,
    listTabs,
    fetchTabGrid,
  };
}
