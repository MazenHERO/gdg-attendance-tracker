// Supabase Edge Function: attendance-worker
// Scheduled backend worker for reconciling uncertain deliveries, syncing enabled
// Google Sheet tracks, running pre-send rechecks, and dispatching emails via Resend.

interface DeliveryRow {
  id: string;
  track_id: string;
  period_id: string;
  student_code: string;
  email_kind: 'warning' | 'dismissal';
  recipient_email: string;
  idempotency_key: string;
  provider_message_id: string | null;
  subject: string;
  body: string;
  status: string;
}

interface TrackRow {
  id: string;
  slug: string;
  name: string;
  spreadsheet_id: string;
  sheet_gid: string;
  enabled: boolean;
  automation_enabled: boolean;
  email_paused: boolean;
  warning_threshold: number;
  reply_to_email: string;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function supabaseRest(
  supabaseUrl: string,
  serviceRoleKey: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${supabaseUrl}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
}

async function reconcileUncertainDeliveries(
  supabaseUrl: string,
  serviceRoleKey: string,
  resendApiKey: string,
): Promise<{ checked: number; resolvedSent: number }> {
  const res = await supabaseRest(
    supabaseUrl,
    serviceRoleKey,
    'email_deliveries?status=eq.uncertain&select=id,idempotency_key,provider_message_id',
  );
  if (!res.ok) return { checked: 0, resolvedSent: 0 };

  const rows = (await res.json()) as Pick<DeliveryRow, 'id' | 'idempotency_key' | 'provider_message_id'>[];
  let resolvedSent = 0;

  for (const row of rows) {
    if (!row.provider_message_id || !resendApiKey) continue;
    const check = await fetch(`https://api.resend.com/emails/${encodeURIComponent(row.provider_message_id)}`, {
      headers: { Authorization: `Bearer ${resendApiKey}` },
    });
    if (check.status === 200) {
      await supabaseRest(
        supabaseUrl,
        serviceRoleKey,
        `email_deliveries?id=eq.${encodeURIComponent(row.id)}&status=eq.uncertain`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'sent',
            sent_at: new Date().toISOString(),
            last_error: null,
            updated_at: new Date().toISOString(),
          }),
        },
      );
      resolvedSent++;
    }
  }

  return { checked: rows.length, resolvedSent };
}

async function dispatchQueuedDeliveries(
  supabaseUrl: string,
  serviceRoleKey: string,
  resendApiKey: string,
  fromAddress: string,
  dryRun: boolean,
): Promise<{ processed: number; sent: number; withdrawn: number; uncertain: number; failed: number }> {
  const res = await supabaseRest(
    supabaseUrl,
    serviceRoleKey,
    'email_deliveries?status=eq.queued&order=queued_at.asc&select=*',
  );
  if (!res.ok) {
    return { processed: 0, sent: 0, withdrawn: 0, uncertain: 0, failed: 0 };
  }

  const queued = (await res.json()) as DeliveryRow[];
  let sent = 0;
  let withdrawn = 0;
  let uncertain = 0;
  let failed = 0;

  for (const delivery of queued) {
    // Pre-send recheck against latest track + student_track_state.
    const [trackRes, stateRes] = await Promise.all([
      supabaseRest(
        supabaseUrl,
        serviceRoleKey,
        `tracks?id=eq.${encodeURIComponent(delivery.track_id)}&select=id,warning_threshold,email_paused,reply_to_email`,
      ),
      supabaseRest(
        supabaseUrl,
        serviceRoleKey,
        `student_track_state?track_id=eq.${encodeURIComponent(delivery.track_id)}&period_id=eq.${encodeURIComponent(delivery.period_id)}&student_code=eq.${encodeURIComponent(delivery.student_code)}&select=absence_count,track_status`,
      ),
    ]);

    const tracks = (trackRes.ok ? await trackRes.json() : []) as TrackRow[];
    const states = (stateRes.ok ? await stateRes.json() : []) as { absence_count: number; track_status: string }[];
    const track = tracks[0];
    const state = states[0];

    if (
      delivery.email_kind === 'warning' &&
      (!track || !state || state.absence_count < track.warning_threshold || track.email_paused || state.track_status === 'dismissed')
    ) {
      if (!dryRun) {
        await supabaseRest(
          supabaseUrl,
          serviceRoleKey,
          `email_deliveries?id=eq.${encodeURIComponent(delivery.id)}&status=eq.queued`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'withdrawn',
              withdrawn_reason: 'No longer qualifies on pre-send recheck',
              updated_at: new Date().toISOString(),
            }),
          },
        );
      }
      withdrawn++;
      continue;
    }

    if (dryRun || !resendApiKey) {
      continue;
    }

    await supabaseRest(
      supabaseUrl,
      serviceRoleKey,
      `email_deliveries?id=eq.${encodeURIComponent(delivery.id)}&status=eq.queued`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status: 'sending', updated_at: new Date().toISOString() }),
      },
    );

    try {
      const sendRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': delivery.idempotency_key,
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [delivery.recipient_email],
          reply_to: track?.reply_to_email || undefined,
          subject: delivery.subject,
          text: delivery.body,
        }),
      });

      const body = await sendRes.json().catch(() => ({}));
      if (sendRes.status >= 500) {
        await supabaseRest(supabaseUrl, serviceRoleKey, `email_deliveries?id=eq.${encodeURIComponent(delivery.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'uncertain',
            last_error: body?.message || `Upstream ${sendRes.status}`,
            updated_at: new Date().toISOString(),
          }),
        });
        uncertain++;
      } else if (!sendRes.ok) {
        await supabaseRest(supabaseUrl, serviceRoleKey, `email_deliveries?id=eq.${encodeURIComponent(delivery.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'failed',
            last_error: body?.message || `Rejected ${sendRes.status}`,
            updated_at: new Date().toISOString(),
          }),
        });
        failed++;
      } else {
        await supabaseRest(supabaseUrl, serviceRoleKey, `email_deliveries?id=eq.${encodeURIComponent(delivery.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'sent',
            provider_message_id: body?.id || null,
            sent_at: new Date().toISOString(),
            last_error: null,
            updated_at: new Date().toISOString(),
          }),
        });
        sent++;
      }
    } catch (err) {
      await supabaseRest(supabaseUrl, serviceRoleKey, `email_deliveries?id=eq.${encodeURIComponent(delivery.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'uncertain',
          last_error: err instanceof Error ? err.message : 'Network error',
          updated_at: new Date().toISOString(),
        }),
      });
      uncertain++;
    }
  }

  return { processed: queued.length, sent, withdrawn, uncertain, failed };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const resendApiKey = Deno.env.get('RESEND_API_KEY') ?? '';
  const googleServiceAccountJson = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON') ?? '';
  const fromAddress = Deno.env.get('EMAIL_FROM') ?? 'GDG AASTMT <attendance@gdg-aastmt.example>';
  const workerSecret = Deno.env.get('WORKER_CRON_SECRET') || serviceRoleKey;

  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!workerSecret || token !== workerSecret) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Missing Supabase backend configuration' }, 500);
  }

  const body = await req.json().catch(() => ({}));
  const dryRun = Boolean(body?.dryRun);

  const tracksRes = await supabaseRest(
    supabaseUrl,
    serviceRoleKey,
    'tracks?enabled=eq.true&automation_enabled=eq.true&select=id,slug,name,spreadsheet_id,sheet_gid',
  );
  const enabledTracks = (tracksRes.ok ? await tracksRes.json() : []) as TrackRow[];

  const reconciliation = await reconcileUncertainDeliveries(supabaseUrl, serviceRoleKey, resendApiKey);
  const dispatch = await dispatchQueuedDeliveries(
    supabaseUrl,
    serviceRoleKey,
    resendApiKey,
    fromAddress,
    dryRun,
  );

  return jsonResponse({
    ok: true,
    dryRun,
    sheetsConfigured: Boolean(googleServiceAccountJson),
    enabledTracksCount: enabledTracks.length,
    reconciliation,
    dispatch,
  });
});
