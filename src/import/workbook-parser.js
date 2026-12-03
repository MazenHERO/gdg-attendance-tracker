const STUDENT_ID_HEADERS = new Set([
  'student id',
  'student_id',
  'id',
  'student code',
  'student_code',
  'code',
]);

const FULL_NAME_HEADERS = new Set([
  'full name',
  'full_name',
  'name',
  'student name',
]);

const BOUNDARY_HEADERS = new Set([
  'session boundary',
  'session_boundary',
]);

const STATE_MAP = new Map([
  ['held', 'Held'],
  ['planned', 'Planned'],
  ['cancelled', 'Cancelled'],
]);

const DATE_PATTERNS = [
  /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/,
  /^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}$/,
  /^\d{1,2}[\s-]+[A-Za-z]{3,9}(?:[\s,-]+\d{2,4})?$/,
  /^[A-Za-z]{3,9}[\s-]+\d{1,2}(?:,?\s*\d{2,4})?$/,
];

function normalizeHeader(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function parseSessionState(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return STATE_MAP.get(key) ?? null;
}

function looksLikeDate(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return false;
  return DATE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Inspects a single row for Student ID, Full Name, and Session boundary columns.
 * @param {string[]} row
 * @returns {{ idCol: number, nameCol: number, boundaryCol: number, matchCount: number }}
 */
function findHeadersInRow(row = []) {
  let idCol = -1;
  let nameCol = -1;
  let boundaryCol = -1;

  for (let col = 0; col < row.length; col++) {
    const norm = normalizeHeader(row[col]);
    if (!norm) continue;
    if (idCol === -1 && STUDENT_ID_HEADERS.has(norm)) idCol = col;
    else if (nameCol === -1 && FULL_NAME_HEADERS.has(norm)) nameCol = col;
    else if (boundaryCol === -1 && BOUNDARY_HEADERS.has(norm)) boundaryCol = col;
  }

  const matchCount = (idCol !== -1 ? 1 : 0) + (nameCol !== -1 ? 1 : 0) + (boundaryCol !== -1 ? 1 : 0);
  return { idCol, nameCol, boundaryCol, matchCount };
}

/**
 * Determines which of the 3 metadata rows above the header row holds states, dates, and titles.
 * Defaults to [title, date, state] top-to-bottom when unambiguous.
 * @param {string[][]} grid
 * @param {number} headerRow
 * @param {number} startCol
 * @param {number} endCol
 * @returns {{ titleRow: number, dateRow: number, stateRow: number }}
 */
function detectMetadataRows(grid, headerRow, startCol, endCol) {
  const defaultTitle = headerRow - 4;
  const defaultDate = headerRow - 3;
  const defaultState = headerRow - 2;
  const candidates = [defaultTitle, defaultDate, defaultState].filter((idx) => idx >= 0);

  const stats = candidates.map((rowIdx) => {
    const row = grid[rowIdx] || [];
    let stateHits = 0;
    let dateHits = 0;
    for (let col = startCol; col < endCol; col++) {
      const val = String(row[col] ?? '').trim();
      if (!val) continue;
      if (parseSessionState(val) !== null) stateHits++;
      if (looksLikeDate(val)) dateHits++;
    }
    return { rowIdx, stateHits, dateHits };
  });

  // Pick state row (prefer defaultState on tie).
  const stateSorted = [...stats].sort((a, b) => {
    if (b.stateHits !== a.stateHits) return b.stateHits - a.stateHits;
    if (a.rowIdx === defaultState) return -1;
    if (b.rowIdx === defaultState) return 1;
    return b.rowIdx - a.rowIdx;
  });
  const stateRow = stateSorted[0]?.rowIdx ?? defaultState;

  // Pick date row from remaining rows (prefer defaultDate on tie).
  const remainingForDate = stats.filter((s) => s.rowIdx !== stateRow);
  const dateSorted = [...remainingForDate].sort((a, b) => {
    if (b.dateHits !== a.dateHits) return b.dateHits - a.dateHits;
    if (a.rowIdx === defaultDate) return -1;
    if (b.rowIdx === defaultDate) return 1;
    return a.rowIdx - b.rowIdx;
  });
  const dateRow = dateSorted[0]?.rowIdx ?? defaultDate;

  // Remaining row holds session titles.
  const titleRow = candidates.find((idx) => idx !== stateRow && idx !== dateRow) ?? defaultTitle;

  return { titleRow, dateRow, stateRow };
}

/**
 * Parses a 2D track attendance grid (from Google Sheets FORMATTED_VALUE or parseCsvGrid).
 * Enforces expected row-10 header placement, column order, metadata rows 6-8,
 * Session boundary cutoff, and per-sheet duplicate Student ID detection.
 *
 * @param {string[][]} grid
 * @param {{ expectedHeaderRowIndex?: number }} [options]
 * @returns {{
 *   ok: boolean,
 *   headerRowIndex: number | null,
 *   boundaryCol: number | null,
 *   sessions: Array<{ col_index: number, title: string, session_date: string, state: 'Held' | 'Planned' | 'Cancelled' }>,
 *   students: Array<{ row_no: number, student_code: string, full_name: string, marks: Array<{ col_index: number, raw_mark: string }> }>,
 *   duplicateSheetIds: Array<{ student_code: string, rows: number[] }>,
 *   layoutErrors: string[]
 * }}
 */
export function parseTrackGrid(grid, options = {}) {
  const expectedHeaderRowIndex = options.expectedHeaderRowIndex ?? 9;
  const fail = (layoutErrors, headerRowIndex = null, boundaryCol = null) => ({
    ok: false,
    headerRowIndex,
    boundaryCol,
    sessions: [],
    students: [],
    duplicateSheetIds: [],
    layoutErrors,
  });

  if (!Array.isArray(grid) || grid.length === 0) {
    return fail(['Sheet grid is empty.']);
  }

  const layoutErrors = [];
  const expectedMatch = expectedHeaderRowIndex < grid.length
    ? findHeadersInRow(grid[expectedHeaderRowIndex])
    : { idCol: -1, nameCol: -1, boundaryCol: -1, matchCount: 0 };

  let headerRow = expectedHeaderRowIndex;
  let headerMatch = expectedMatch;

  if (expectedMatch.matchCount < 3) {
    let bestRow = -1;
    let bestMatch = { idCol: -1, nameCol: -1, boundaryCol: -1, matchCount: 0 };
    const scanLimit = Math.min(14, grid.length - 1);

    for (let r = 0; r <= scanLimit; r++) {
      if (r === expectedHeaderRowIndex) continue;
      const candidate = findHeadersInRow(grid[r]);
      if (candidate.matchCount > bestMatch.matchCount) {
        bestMatch = candidate;
        bestRow = r;
      }
    }

    if (bestMatch.matchCount === 3 || (bestMatch.matchCount >= 2 && bestMatch.matchCount > expectedMatch.matchCount)) {
      headerRow = bestRow;
      headerMatch = bestMatch;
      layoutErrors.push(
        `Header row moved from expected row ${expectedHeaderRowIndex + 1} to row ${bestRow + 1}.`,
      );
    } else if (expectedMatch.matchCount === 0 && bestMatch.matchCount === 0) {
      layoutErrors.push(
        `Could not find required headers (Student ID, Full Name, Session boundary) at row ${expectedHeaderRowIndex + 1}.`,
      );
      return fail(layoutErrors);
    }
  }

  const { idCol, nameCol, boundaryCol } = headerMatch;
  const missingHeaders = [];
  if (idCol === -1) missingHeaders.push('Student ID');
  if (nameCol === -1) missingHeaders.push('Full Name');
  if (boundaryCol === -1) missingHeaders.push('Session boundary');

  if (missingHeaders.length > 0) {
    layoutErrors.push(
      `Missing required header(s) on row ${headerRow + 1}: ${missingHeaders.join(', ')}.`,
    );
    return fail(layoutErrors, headerRow, boundaryCol !== -1 ? boundaryCol : null);
  }

  if (idCol >= nameCol) {
    layoutErrors.push(
      `Column order error on row ${headerRow + 1}: "Student ID" (column ${idCol + 1}) must appear before "Full Name" (column ${nameCol + 1}).`,
    );
  }
  if (boundaryCol <= nameCol) {
    layoutErrors.push(
      `Column order error on row ${headerRow + 1}: "Session boundary" (column ${boundaryCol + 1}) must appear after "Full Name" (column ${nameCol + 1}).`,
    );
  }

  if (layoutErrors.length > 0) {
    return fail(layoutErrors, headerRow, boundaryCol);
  }

  if (boundaryCol - nameCol - 1 <= 0) {
    layoutErrors.push('No session columns exist between "Full Name" and "Session boundary".');
    return fail(layoutErrors, headerRow, boundaryCol);
  }

  const { titleRow, dateRow, stateRow } = detectMetadataRows(grid, headerRow, nameCol + 1, boundaryCol);
  const sessions = [];

  for (let col = nameCol + 1; col < boundaryCol; col++) {
    const rawTitle = String(grid[titleRow]?.[col] ?? '').trim();
    const rawDate = String(grid[dateRow]?.[col] ?? '').trim();
    const rawState = String(grid[stateRow]?.[col] ?? '').trim();
    const headerLabel = String(grid[headerRow]?.[col] ?? '').trim();

    let hasStudentMarks = false;
    for (let r = headerRow + 1; r < grid.length; r++) {
      if (String(grid[r]?.[col] ?? '').trim() !== '') {
        hasStudentMarks = true;
        break;
      }
    }

    const isColumnActive = rawTitle !== '' || rawDate !== '' || rawState !== '' || headerLabel !== '' || hasStudentMarks;
    if (!isColumnActive) continue;

    const state = parseSessionState(rawState);
    if (!state) {
      const label = rawTitle || headerLabel || `Column ${col + 1}`;
      layoutErrors.push(
        `Session column ${col + 1} ("${label}") has missing or invalid state "${rawState}". Expected Held, Planned, or Cancelled.`,
      );
      continue;
    }

    sessions.push({
      col_index: col,
      title: rawTitle || headerLabel || `Session ${sessions.length + 1}`,
      session_date: rawDate,
      state,
    });
  }

  if (sessions.length === 0 && layoutErrors.length === 0) {
    layoutErrors.push('No session columns found before "Session boundary".');
  }

  if (layoutErrors.length > 0) {
    return fail(layoutErrors, headerRow, boundaryCol);
  }

  const students = [];
  const seenByCode = new Map();

  for (let r = headerRow + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const studentCode = String(row[idCol] ?? '').trim();
    const fullName = String(row[nameCol] ?? '').trim();
    const hasAnySessionMark = sessions.some((s) => String(row[s.col_index] ?? '').trim() !== '');

    if (!studentCode && !fullName && !hasAnySessionMark) continue;
    if (!studentCode) continue;

    const rowNo = r + 1;
    if (seenByCode.has(studentCode)) {
      seenByCode.get(studentCode).push(rowNo);
      continue;
    }

    seenByCode.set(studentCode, [rowNo]);
    students.push({
      row_no: rowNo,
      student_code: studentCode,
      full_name: fullName,
      marks: sessions.map((s) => ({
        col_index: s.col_index,
        raw_mark: String(row[s.col_index] ?? '').trim(),
      })),
    });
  }

  const duplicateSheetIds = [];
  for (const [studentCode, rows] of seenByCode.entries()) {
    if (rows.length > 1) {
      duplicateSheetIds.push({ student_code: studentCode, rows });
    }
  }

  return {
    ok: true,
    headerRowIndex: headerRow,
    boundaryCol,
    sessions,
    students,
    duplicateSheetIds,
    layoutErrors: [],
  };
}
