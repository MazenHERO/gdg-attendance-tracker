const MARK_LOOKUP = new Map([
  ['present', 'Present'],
  ['p', 'Present'],
  ['late', 'Late'],
  ['l', 'Late'],
  ['excused', 'Excused'],
  ['e', 'Excused'],
  ['absent', 'Absent'],
  ['a', 'Absent'],
]);

/**
 * Normalizes a raw attendance mark string into one of the canonical attendance statuses.
 * @param {string | null | undefined} raw
 * @returns {'Present' | 'Late' | 'Excused' | 'Absent' | 'Not recorded' | 'Invalid'}
 */
export function normalizeMark(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (key === '') return 'Not recorded';
  return MARK_LOOKUP.get(key) ?? 'Invalid';
}

/**
 * Normalizes marksByCol (Map, plain object, or array of { col_index, raw_mark }) into a Map.
 * @param {Map<number, string> | Record<string, string> | Array<{ col_index: number, raw_mark?: string }> | null | undefined} marksByCol
 * @returns {Map<number, string>}
 */
function toMarkMap(marksByCol) {
  const map = new Map();
  if (!marksByCol) return map;

  if (marksByCol instanceof Map) {
    for (const [col, raw] of marksByCol.entries()) {
      map.set(Number(col), String(raw ?? '').trim());
    }
    return map;
  }

  if (Array.isArray(marksByCol)) {
    for (const entry of marksByCol) {
      if (!entry || entry.col_index === undefined || entry.col_index === null) continue;
      map.set(Number(entry.col_index), String(entry.raw_mark ?? '').trim());
    }
    return map;
  }

  if (typeof marksByCol === 'object') {
    for (const [col, raw] of Object.entries(marksByCol)) {
      map.set(Number(col), String(raw ?? '').trim());
    }
  }
  return map;
}

/**
 * Evaluates a student's attendance across track sessions, counting only Held sessions.
 * Planned and Cancelled sessions are recorded in `marks` but contribute 0 absences and 0 missing records.
 *
 * @param {Array<{ col_index: number, title: string, session_date: string, state: 'Held' | 'Planned' | 'Cancelled' }>} sessions
 * @param {Map<number, string> | Record<string, string> | Array<{ col_index: number, raw_mark?: string }>} marksByCol
 * @returns {{
 *   absence_count: number,
 *   held_sessions_count: number,
 *   present_count: number,
 *   late_count: number,
 *   excused_count: number,
 *   missing_count: number,
 *   missed_sessions: Array<{ col_index: number, title: string, session_date: string }>,
 *   missing_records: Array<{ col_index: number, title: string, session_date: string }>,
 *   anomalies: Array<{ col_index: number, title: string, session_date: string, raw_mark: string }>,
 *   marks: Array<{ col_index: number, title: string, session_date: string, state: string, raw_mark: string, normalized_mark: string }>
 * }}
 */
export function evaluateStudentAttendance(sessions = [], marksByCol = {}) {
  const markMap = toMarkMap(marksByCol);

  let absence_count = 0;
  let held_sessions_count = 0;
  let present_count = 0;
  let late_count = 0;
  let excused_count = 0;
  let missing_count = 0;
  const missed_sessions = [];
  const missing_records = [];
  const anomalies = [];
  const marks = [];

  for (const session of sessions) {
    const colIndex = Number(session.col_index);
    const title = String(session.title ?? '').trim();
    const sessionDate = String(session.session_date ?? '').trim();
    const state = String(session.state ?? '').trim();
    const rawMark = markMap.get(colIndex) ?? '';
    const normalizedMark = normalizeMark(rawMark);

    marks.push({
      col_index: colIndex,
      title,
      session_date: sessionDate,
      state,
      raw_mark: rawMark,
      normalized_mark: normalizedMark,
    });

    if (state === 'Planned' || state === 'Cancelled' || state !== 'Held') {
      continue;
    }

    held_sessions_count += 1;
    const sessionRef = {
      col_index: colIndex,
      title,
      session_date: sessionDate,
    };

    switch (normalizedMark) {
      case 'Absent':
        absence_count += 1;
        missed_sessions.push(sessionRef);
        break;
      case 'Present':
        present_count += 1;
        break;
      case 'Late':
        late_count += 1;
        break;
      case 'Excused':
        excused_count += 1;
        break;
      case 'Not recorded':
        missing_count += 1;
        missing_records.push(sessionRef);
        break;
      case 'Invalid':
        anomalies.push({
          ...sessionRef,
          raw_mark: rawMark,
        });
        break;
    }
  }

  return {
    absence_count,
    held_sessions_count,
    present_count,
    late_count,
    excused_count,
    missing_count,
    missed_sessions,
    missing_records,
    anomalies,
    marks,
  };
}
