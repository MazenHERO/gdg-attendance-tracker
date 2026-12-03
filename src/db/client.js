// Database wrapper backed by PGlite with the real SQL migrations applied.
// Serializes transactions cleanly and provides an advisory lock helper per track+period.
import { PGlite } from '@electric-sql/pglite';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEV_PASSWORD = 'attendance-demo';
export const DEV_ACCOUNTS = [
  { email: 'ops@gdg.test', name: 'Nadia (operations)', role: 'operations' },
  { email: 'instructor@gdg.test', name: 'Karim (instructor)', role: 'instructor', tracks: ['full-stack'] },
  { email: 'instructor2@gdg.test', name: 'Laila (instructor)', role: 'instructor', tracks: [] },
  { email: 'nostaff@gdg.test', name: 'No role', role: null },
];

export async function createDatabase({ dataDir } = {}) {
  const db = new PGlite(dataDir);
  await db.waitReady;

  const applied = await db.query(`select to_regclass('public.tracks') as t`);
  if (!applied.rows[0]?.t) {
    const dir = path.join(root, 'supabase', 'migrations');
    const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
    for (const file of files) {
      await db.exec(await readFile(path.join(dir, file), 'utf8'));
    }
  }

  let txQueue = Promise.resolve();

  function runSerialized(fn) {
    const next = txQueue.then(fn, fn);
    txQueue = next.catch(() => {});
    return next;
  }

  return {
    raw: db,
    query(sql, params = []) {
      return runSerialized(() => db.query(sql, params));
    },
    transaction(fn) {
      return runSerialized(async () => {
        await db.exec('begin');
        try {
          const client = {
            query: (sql, params = []) => db.query(sql, params),
            exec: sql => db.exec(sql),
            lockTrackPeriod: (trackId, periodId) =>
              db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`attendance:${trackId}:${periodId}`]),
          };
          const result = await fn(client);
          await db.exec('commit');
          return result;
        } catch (error) {
          await db.exec('rollback');
          throw error;
        }
      });
    },
    async close() {
      await db.close?.();
    },
  };
}

export async function seedDevStaff(db) {
  const userIds = new Map();
  for (const acc of DEV_ACCOUNTS) {
    if (!acc.role) continue;
    const res = await db.query(
      `insert into public.staff (email, display_name, role, active)
       values ($1, $2, $3, true)
       on conflict (email) do update set display_name = excluded.display_name, role = excluded.role, active = true
       returning user_id`,
      [acc.email.toLowerCase(), acc.name, acc.role],
    );
    const userId = res.rows[0].user_id;
    userIds.set(acc.email, userId);

    for (const slug of acc.tracks || []) {
      await db.query(
        `insert into public.track_instructors (track_id, staff_id)
         select id, $1 from public.tracks where slug = $2
         on conflict do nothing`,
        [userId, slug],
      );
    }
  }
  return userIds;
}
