import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const distDir = path.join(root, 'dist');

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
await cp(publicDir, distDir, { recursive: true });

const config = {
  apiUrl:
    process.env.ATTENDANCE_API_URL ||
    'https://qmlqxpjglqwvsyhakzmv.supabase.co/functions/v1/attendance-api',
  attendanceApiKey:
    process.env.ATTENDANCE_API_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    'sb_publishable_wouiQKZATOKEcOJnvuSPiw_WlS6te_9',
  supabaseUrl: process.env.HUB_SUPABASE_URL || 'https://chrtqjkiisonqyfovcih.supabase.co',
  supabaseKey:
    process.env.HUB_SUPABASE_PUBLISHABLE_KEY ||
    'sb_publishable_zvszN9bdzb_WlrkhrKlzug_bR9xamoX',
  hubUrl: process.env.HUB_URL || 'https://mazenhero.github.io/gdg-aastmt-hub/',
  environment: process.env.APP_ENV || 'Production',
  googleSheetId: '1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50',
  defaultTrackGid: '1378167026',
};

await writeFile(
  path.join(distDir, 'config.js'),
  `window.ATTENDANCE_CONFIG = ${JSON.stringify(config, null, 2)};\n`,
  'utf8',
);
await writeFile(path.join(distDir, '.nojekyll'), '\n', 'utf8');

const forbidden = [];
async function scan(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await scan(full);
    } else if (/^\.env|\.csv$|service-account/i.test(entry.name) || /service_role|private_key/i.test(entry.name)) {
      forbidden.push(path.relative(distDir, full));
    }
  }
}
await scan(distDir);
if (forbidden.length) {
  throw new Error(`Forbidden files found in dist/: ${forbidden.join(', ')}`);
}

console.log(`Built dist/ (${config.apiUrl ? 'api configured' : 'same-origin / unconfigured API URL'})`);
