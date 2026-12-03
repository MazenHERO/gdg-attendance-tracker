const STUDENT_ID_HEADERS = new Set([
  'student id',
  'student_id',
  'id',
  'code',
  'student code',
  'student_code',
  'registration number',
  'reg no',
]);

const FULL_NAME_HEADERS = new Set([
  'full name',
  'full_name',
  'name',
  'student name',
]);

const EMAIL_HEADERS = new Set([
  'email',
  'e-mail',
  'email address',
  'mail',
]);

const STUDENT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
const EMAIL_RE = /^[^\s@]+@(?:[^\s@.]+\.)+[^\s@.]{2,}$/;
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const PURE_NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * Normalizes a header cell for matching against known column aliases.
 * @param {string} value
 * @returns {string}
 */
function normalizeHeader(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Auto-detects delimiter (comma, tab, or semicolon) from the first lines outside quotes.
 * @param {string} text
 * @returns {string}
 */
function detectDelimiter(text) {
  const counts = { ',': 0, '\t': 0, ';': 0 };
  let inQuotes = false;
  let lineCount = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes) {
      if (ch === ',' || ch === '\t' || ch === ';') {
        counts[ch]++;
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        if (counts[','] > 0 || counts['\t'] > 0 || counts[';'] > 0) break;
        lineCount++;
        if (lineCount >= 5) break;
      }
    }
  }

  let best = ',';
  let bestCount = counts[','];
  for (const delim of ['\t', ';']) {
    if (counts[delim] > bestCount) {
      best = delim;
      bestCount = counts[delim];
    }
  }
  return best;
}

/**
 * Parses RFC-4180 CSV, TSV, or semicolon-delimited text into a 2D string grid.
 * Strips UTF-8 BOM and preserves every cell as a raw string without altering leading zeros.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsvGrid(text) {
  if (typeof text !== 'string' || text.length === 0) return [];

  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (source.length === 0) return [];

  const delimiter = detectDelimiter(source);
  const grid = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  let cellStartedWithQuote = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];

    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0 && !cellStartedWithQuote) {
      inQuotes = true;
      cellStartedWithQuote = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
      cellStartedWithQuote = false;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      row.push(cell);
      grid.push(row);
      row = [];
      cell = '';
      cellStartedWithQuote = false;
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0 || cellStartedWithQuote) {
    row.push(cell);
    grid.push(row);
  }

  return grid;
}

/**
 * Checks syntactic email validity and normalizes valid emails to lowercase.
 * Never infers an email from a name.
 * @param {string} raw
 * @returns {string | null}
 */
function normalizeEmail(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || !EMAIL_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

/**
 * Parses an authorized student roster CSV and surfaces missing emails, duplicate IDs,
 * and conflicting ID/email matches without ever inferring emails from names.
 * @param {string} text
 * @returns {{
 *   rows: Array<{ row_no: number, student_code: string, full_name: string, email: string | null, status: 'valid' | 'missing_email' | 'conflicting' | 'duplicate' | 'invalid', conflict_details: string | null }>,
 *   issues: Array<{ row_no: number, student_code: string, full_name: string, issue_type: 'missing_email' | 'duplicate_id' | 'conflicting_match', details: string }>,
 *   counts: { total: number, valid: number, missing_email: number, conflicting: number, duplicate: number, invalid: number, issues: number }
 * }}
 */
export function parseAuthorizedRosterCsv(text) {
  const grid = parseCsvGrid(text);
  const emptyResult = {
    rows: [],
    issues: [],
    counts: { total: 0, valid: 0, missing_email: 0, conflicting: 0, duplicate: 0, invalid: 0, issues: 0 },
  };

  if (grid.length === 0) return emptyResult;

  const headerIndex = grid.findIndex((r) => r.some((c) => c.trim() !== ''));
  if (headerIndex === -1) return emptyResult;

  const headerRow = grid[headerIndex];
  let idCol = -1;
  let nameCol = -1;
  let emailCol = -1;

  for (let col = 0; col < headerRow.length; col++) {
    const norm = normalizeHeader(headerRow[col]);
    if (idCol === -1 && STUDENT_ID_HEADERS.has(norm)) idCol = col;
    else if (nameCol === -1 && FULL_NAME_HEADERS.has(norm)) nameCol = col;
    else if (emailCol === -1 && EMAIL_HEADERS.has(norm)) emailCol = col;
  }

  if (idCol === -1 || nameCol === -1) {
    const missing = [];
    if (idCol === -1) missing.push('Student ID');
    if (nameCol === -1) missing.push('Full Name');
    throw new Error(`Authorized roster CSV is missing required column(s): ${missing.join(', ')}.`);
  }

  const rows = [];
  const issues = [];
  const byStudentCode = new Map();
  const byEmail = new Map();

  for (let i = headerIndex + 1; i < grid.length; i++) {
    const rawRow = grid[i];
    if (rawRow.every((c) => c.trim() === '')) continue;

    const rowNo = i + 1;
    const studentCode = String(rawRow[idCol] ?? '').trim();
    const fullName = String(rawRow[nameCol] ?? '').trim();
    const rawEmail = emailCol >= 0 ? String(rawRow[emailCol] ?? '').trim() : '';
    const email = normalizeEmail(rawEmail);

    const invalidReasons = [];
    if (!studentCode) invalidReasons.push('Missing Student ID');
    else if (!STUDENT_CODE_RE.test(studentCode)) invalidReasons.push(`Invalid Student ID format "${studentCode}"`);
    if (!fullName) invalidReasons.push('Missing Full Name');

    const entry = {
      row_no: rowNo,
      student_code: studentCode,
      full_name: fullName,
      email,
      status: invalidReasons.length > 0 ? 'invalid' : (email ? 'valid' : 'missing_email'),
      conflict_details: invalidReasons.length > 0 ? invalidReasons.join('; ') : null,
    };

    if (!email) {
      issues.push({
        row_no: rowNo,
        student_code: studentCode,
        full_name: fullName,
        issue_type: 'missing_email',
        details: rawEmail
          ? `Row ${rowNo} has an invalid email address "${rawEmail}".`
          : `Row ${rowNo} is missing an email address.`,
      });
    }

    rows.push(entry);

    if (studentCode) {
      if (!byStudentCode.has(studentCode)) byStudentCode.set(studentCode, []);
      byStudentCode.get(studentCode).push(entry);
    }

    if (email) {
      if (!byEmail.has(email)) byEmail.set(email, []);
      byEmail.get(email).push(entry);
    }
  }

  const conflictRows = new Set();

  for (const [studentCode, group] of byStudentCode.entries()) {
    if (group.length < 2) continue;
    const rowNumbers = group.map((r) => r.row_no).join(', ');
    const distinctNames = new Set(group.map((r) => r.full_name.trim().replace(/\s+/g, ' ').toLowerCase()));
    const distinctEmails = new Set(group.map((r) => r.email ?? ''));
    const hasConflict = distinctNames.size > 1 || distinctEmails.size > 1;

    for (const entry of group) {
      issues.push({
        row_no: entry.row_no,
        student_code: studentCode,
        full_name: entry.full_name,
        issue_type: 'duplicate_id',
        details: `Student ID "${studentCode}" appears multiple times (rows ${rowNumbers}).`,
      });

      if (hasConflict) {
        const detail = `Duplicate Student ID "${studentCode}" across rows ${rowNumbers} has disagreeing name or email values.`;
        issues.push({
          row_no: entry.row_no,
          student_code: studentCode,
          full_name: entry.full_name,
          issue_type: 'conflicting_match',
          details: detail,
        });
        conflictRows.add(entry.row_no);
        if (entry.status !== 'invalid') {
          entry.status = 'conflicting';
          entry.conflict_details = entry.conflict_details ? `${entry.conflict_details}; ${detail}` : detail;
        }
      } else if (entry.status !== 'invalid' && entry.status !== 'conflicting') {
        entry.status = 'duplicate';
        const detail = `Duplicate Student ID "${studentCode}" across rows ${rowNumbers}.`;
        entry.conflict_details = entry.conflict_details ? `${entry.conflict_details}; ${detail}` : detail;
      }
    }
  }

  for (const [email, group] of byEmail.entries()) {
    const distinctCodes = new Set(group.map((r) => r.student_code).filter(Boolean));
    if (distinctCodes.size < 2) continue;

    const codeList = [...distinctCodes].join(', ');
    const detail = `Email "${email}" is shared across multiple Student IDs (${codeList}).`;

    for (const entry of group) {
      if (!conflictRows.has(entry.row_no)) {
        issues.push({
          row_no: entry.row_no,
          student_code: entry.student_code,
          full_name: entry.full_name,
          issue_type: 'conflicting_match',
          details: detail,
        });
        conflictRows.add(entry.row_no);
      } else {
        issues.push({
          row_no: entry.row_no,
          student_code: entry.student_code,
          full_name: entry.full_name,
          issue_type: 'conflicting_match',
          details: detail,
        });
      }
      if (entry.status !== 'invalid') {
        entry.status = 'conflicting';
        entry.conflict_details = entry.conflict_details ? `${entry.conflict_details}; ${detail}` : detail;
      }
    }
  }

  const counts = {
    total: rows.length,
    valid: 0,
    missing_email: 0,
    conflicting: 0,
    duplicate: 0,
    invalid: 0,
    issues: issues.length,
  };
  for (const row of rows) {
    counts[row.status]++;
  }

  return { rows, issues, counts };
}

/**
 * Neutralizes spreadsheet formula prefixes unless the value is a pure finite number,
 * and applies RFC-4180 CSV cell quoting.
 * @param {unknown} value
 * @returns {string}
 */
function formatCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);

  if (str.length > 0 && FORMULA_PREFIX_RE.test(str) && !PURE_NUMBER_RE.test(str)) {
    str = `'${str}`;
  }

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Exports records as a UTF-8 BOM + CRLF RFC-4180 CSV string with formula neutralization.
 * @param {Array<Record<string, unknown> | unknown[]>} records
 * @param {Array<string | { key: string, label?: string, header?: string }>} [columns]
 * @returns {string}
 */
export function toCsv(records = [], columns) {
  const normalizedCols = Array.isArray(columns) && columns.length > 0
    ? columns.map((col, idx) =>
        typeof col === 'string'
          ? { key: col, label: col, index: idx }
          : { key: col.key, label: col.label ?? col.header ?? col.key, index: idx },
      )
    : records.length > 0 && records[0] && typeof records[0] === 'object' && !Array.isArray(records[0])
      ? Object.keys(records[0]).map((key, idx) => ({ key, label: key, index: idx }))
      : [];

  if (normalizedCols.length === 0) return '\uFEFF';

  const lines = [normalizedCols.map((col) => formatCsvCell(col.label)).join(',')];

  for (const record of records) {
    const cells = normalizedCols.map((col) => {
      const val = Array.isArray(record) ? record[col.index] : record?.[col.key];
      return formatCsvCell(val);
    });
    lines.push(cells.join(','));
  }

  return `\uFEFF${lines.join('\r\n')}`;
}
