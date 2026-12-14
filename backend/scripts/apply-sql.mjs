// Applies one migration file from sql/ to the database in DATABASE_URL, then
// checks the result. For people without psql:
//
//   DATABASE_URL="postgresql://..." node scripts/apply-sql.mjs sql/008_gift_vouchers.sql
//
// The file runs as a single statement batch (the migrations wrap themselves
// in BEGIN/COMMIT), so it either applies completely or not at all.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const file = process.argv[2];
const url = process.env.DATABASE_URL;

if (!file || !fs.existsSync(file)) {
  console.error('Usage: DATABASE_URL="postgresql://..." node scripts/apply-sql.mjs sql/<file>.sql');
  process.exit(1);
}
if (!url) {
  console.error('DATABASE_URL is not set. Use the production connection string from the hosting settings.');
  process.exit(1);
}

const host = (() => {
  try {
    return new URL(url).host;
  } catch {
    return '(unparsable URL)';
  }
})();
console.log(`Applying ${path.basename(file)} to ${host} ...`);

const client = new pg.Client({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
try {
  await client.connect();
  await client.query(fs.readFileSync(file, 'utf8'));
  console.log('Applied.');

  if (path.basename(file).startsWith('008_')) {
    const { rows } = await client.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN ('gift_vouchers', 'gift_voucher_items', 'gift_voucher_events')
        ORDER BY table_name`,
    );
    const found = rows.map((r) => r.table_name);
    console.log(`Check: ${found.length}/3 gift voucher tables present (${found.join(', ')}).`);
    if (found.length !== 3) process.exitCode = 1;
  }
} catch (err) {
  console.error('Failed, nothing was changed:', err.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
