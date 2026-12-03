import { pathToFileURL } from 'node:url';
import { createDatabase } from '../db/client.js';
import { createEmailProvider } from '../email/provider.js';
import { createGoogleSheetsClient } from '../import/google-sheets.js';
import { createAttendanceService } from '../services/sync-service.js';

export async function runSyncAndDispatch({
  dataDir = process.env.DATA_DIR || undefined,
  dryRun = process.env.DRY_RUN === 'true',
  emailProvider: providedEmailProvider = null,
  sheetsClient: providedSheetsClient = null,
} = {}) {
  const db = await createDatabase({ dataDir });

  try {
    const emailProvider =
      providedEmailProvider ||
      createEmailProvider({
        mode: dryRun ? 'dry_run' : process.env.EMAIL_MODE || 'dry_run',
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
    const tracksRes = await db.query(
      `select id, slug, name
       from public.tracks
       where enabled = true and automation_enabled = true
       order by created_at asc`,
    );

    const trackResults = [];
    for (const track of tracksRes.rows) {
      try {
        const res = await service.syncTrack({
          trackId: track.id,
          source: 'google_sheets',
          dryRun,
          dispatchEmails: false,
        });
        trackResults.push({ trackId: track.id, slug: track.slug, ...res });
      } catch (err) {
        trackResults.push({
          trackId: track.id,
          slug: track.slug,
          ok: false,
          error: err?.message || 'Sync failed',
        });
      }
    }

    const dispatch = await service.dispatchQueue({ dryRun });
    return {
      dryRun,
      tracksSynced: trackResults,
      dispatch,
    };
  } finally {
    await db.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const summary = await runSyncAndDispatch();
  console.log(JSON.stringify(summary, null, 2));
}
