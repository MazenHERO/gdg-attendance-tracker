const DEFAULT_WARNING_SUBJECT = 'Attendance warning — GDG AASTMT {{track}}';
const DEFAULT_WARNING_BODY = [
  'Hi {{first_name}},',
  '',
  'You have reached {{absence_count}} recorded absences in the {{track}} track.',
  '',
  'Missed held sessions:',
  '{{missed_sessions}}',
  '',
  'If you believe any attendance mark is incorrect, please reply to {{reply_to}} so our operations team can review it with your track instructor.',
  '',
  'Best regards,',
  'GDG AASTMT Operations',
].join('\n');

const DEFAULT_DISMISSAL_SUBJECT = 'Dismissal notice — GDG AASTMT {{track}}';
const DEFAULT_DISMISSAL_BODY = [
  'Hi {{first_name}},',
  '',
  'Following your attendance warning and subsequent recorded absences ({{absence_count}} total in {{track}}), your enrollment in the {{track}} track has been marked as dismissed after operations review.',
  '',
  'Missed held sessions:',
  '{{missed_sessions}}',
  '',
  'If you have questions or believe an error occurred, reply to {{reply_to}}.',
  '',
  'Regards,',
  'GDG AASTMT Operations',
].join('\n');

export function extractFirstName(fullName) {
  const trimmed = String(fullName ?? '').trim();
  if (!trimmed) return 'Student';
  return trimmed.split(/\s+/)[0];
}

export function formatMissedSessions(missedSessions = []) {
  let list = missedSessions;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list) || list.length === 0) return '';
  return list
    .map((session) => {
      const title = String(session?.title ?? 'Session').trim() || 'Session';
      const date = String(session?.session_date ?? session?.sessionDate ?? session?.date ?? '').trim();
      return date ? `- ${title} (${date})` : `- ${title}`;
    })
    .join('\n');
}

export function renderTemplate(template, vars = {}) {
  const source = String(template ?? '');
  return source.replace(/\{\{\s*(first_name|full_name|track|absence_count|missed_sessions|reply_to)\s*\}\}/g, (_, key) => {
    const value = vars[key];
    return value === undefined || value === null ? '' : String(value);
  });
}

function buildVars(track, studentState) {
  const fullName = String(studentState?.full_name ?? studentState?.fullName ?? '').trim();
  const missedSessions = studentState?.missed_sessions ?? studentState?.missedSessions ?? [];
  const absenceCount = studentState?.absence_count ?? studentState?.absenceCount ?? 0;
  return {
    first_name: extractFirstName(fullName),
    full_name: fullName,
    track: String(track?.name ?? '').trim(),
    absence_count: String(absenceCount),
    missed_sessions: formatMissedSessions(missedSessions) || '- (No session details recorded)',
    reply_to: String(track?.reply_to_email ?? track?.replyToEmail ?? 'operations@gdg-aastmt.example').trim(),
  };
}

function cleanSubject(raw) {
  return String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function cleanBody(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function buildWarningEmail(track, studentState) {
  const vars = buildVars(track, studentState);
  const subjectTpl = track?.warning_subject_template || DEFAULT_WARNING_SUBJECT;
  const bodyTpl = track?.warning_body_template || DEFAULT_WARNING_BODY;
  return {
    subject: cleanSubject(renderTemplate(subjectTpl, vars)),
    text: cleanBody(renderTemplate(bodyTpl, vars)),
  };
}

export function buildDismissalEmail(track, studentState) {
  const vars = buildVars(track, studentState);
  const subjectTpl = track?.dismissal_subject_template || DEFAULT_DISMISSAL_SUBJECT;
  const bodyTpl = track?.dismissal_body_template || DEFAULT_DISMISSAL_BODY;
  return {
    subject: cleanSubject(renderTemplate(subjectTpl, vars)),
    text: cleanBody(renderTemplate(bodyTpl, vars)),
  };
}
