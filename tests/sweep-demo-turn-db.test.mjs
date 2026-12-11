// When the practice accounts' 2-minute turn comes round (database side of the backup sweep).
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import { pathToFileURL } from 'node:url';
test('a practice turn comes round once per interval and only the server can take it', async () => {
  const { PGlite } = await import(pathToFileURL(process.env.DEMO_TEST_DEPS + '/node_modules/@electric-sql/pglite/dist/index.js').href); const db = new PGlite();
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role;create table engine_sweep_lease(id boolean primary key,last_full_at timestamptz);insert into engine_sweep_lease values(true);`);
    const sql = fs.readFileSync(new URL('../supabase/migrations/20261211091000_sweep_demo_turn.sql', import.meta.url), 'utf8');
    await db.exec(sql); await db.exec(sql);
    const due = async () => (await db.query('select engine_sweep_demo_due(118) d')).rows[0].d;
    assert.equal(await due(), true); assert.equal(await due(), false);
    await db.exec("update engine_sweep_lease set last_demo_at=now()-interval '117 seconds'"); assert.equal(await due(), false);
    await db.exec("update engine_sweep_lease set last_demo_at=now()-interval '118 seconds'"); assert.equal(await due(), true);
    await db.exec('set role authenticated'); await assert.rejects(due(), /permission/);
  } finally { await db.close(); }
});
