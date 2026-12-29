import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('room module transaction preserves a second editor’s work and rolls back incomplete saves', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table projects(id text, organization_id uuid);
      create table organization_members(organization_id uuid, user_id uuid, role text);
      create table spaces(id uuid, project_id text, organization_id uuid, floor_plan_version_id text,
        status text, requirements_json jsonb, updated_at timestamptz default now());
      create table layouts(id uuid, space_id uuid, project_id text, status text);
      create table floor_plan_versions(id text, project_id text, active_version boolean, status text);
      create table module_instances(id uuid primary key, organization_id uuid, project_id text, space_id uuid,
        layout_id uuid, template_id text, category text, label text, config_json jsonb, position_json jsonb,
        status text, validation_json jsonb, created_by uuid, updated_at timestamptz default now());
      create table scene_versions(project_id text, organization_id uuid, status text);
      create table artifacts(project_id text, organization_id uuid, stale boolean);
      create table quotes(project_id text, organization_id uuid, stale boolean check (not stale));
    `);
    await db.exec(readFileSync(new URL('../../../supabase/migrations/20261230000001_atomic_room_module_saves.sql', import.meta.url), 'utf8'));
    const org = '00000000-0000-4000-a000-000000000001';
    const editorA = '00000000-0000-4000-a000-000000000002';
    const editorB = '00000000-0000-4000-a000-000000000003';
    const stranger = '00000000-0000-4000-a000-000000000004';
    const rooms = ['00000000-0000-4000-a000-000000000005', '00000000-0000-4000-a000-000000000006'];
    const layouts = ['00000000-0000-4000-a000-000000000007', '00000000-0000-4000-a000-000000000008'];
    const units = ['00000000-0000-4000-a000-000000000009', '00000000-0000-4000-a000-000000000010'];
    await db.query("insert into projects values ('project', $1)", [org]);
    await db.query("insert into organization_members values ($1, $2, 'designer'), ($1, $3, 'designer')", [org, editorA, editorB]);
    await db.exec("insert into floor_plan_versions values ('plan', 'project', true, 'approved')");
    for (const [index, room] of rooms.entries()) {
      await db.query("insert into spaces values ($1, 'project', $2, 'plan', 'pending', '{}')", [room, org]);
      await db.query("insert into layouts values ($1, $2, 'project', 'approved')", [layouts[index], room]);
    }
    await db.query("insert into scene_versions values ('project', $1, 'approved')", [org]);
    await db.query("insert into quotes values ('project', $1, false)", [org]);
    const candidate = (index: number) => ({
      id: units[index], organization_id: org, project_id: 'project', space_id: rooms[index], layout_id: layouts[index],
      template_id: 'base', label: 'Cabinet', category: 'kitchen-base',
      config_json: { floorPlanVersionId: 'plan', widthMm: 600 }, position_json: { wallId: 'wall', offsetMm: 30 },
      requiredFurnitureKey: 'kitchen_base', validation_json: {},
    });
    const save = (actor: string, module: Record<string, unknown>, expected: string | null = null, neighbours = {}) =>
      db.query<{ saved: { id: string; created_by: string; updated_at: string; config_json: { widthMm: number } } }>(
        'select save_room_module_atomic($1, $2, $3, $4) as saved', [actor, JSON.stringify(module), expected, JSON.stringify(neighbours)]);
    await db.exec('set role authenticated');
    await assert.rejects(save(editorA, candidate(0)), /permission denied/);
    await db.exec('reset role');
    await assert.rejects(save(stranger, candidate(0)), /ROOM_MODULE_WRITE_DENIED/);
    await assert.rejects(save(editorA, candidate(0)), /check constraint/);
    assert.equal((await db.query('select id from module_instances')).rows.length, 0);
    assert.deepEqual((await db.query('select status from scene_versions')).rows, [{ status: 'approved' }]);
    assert.deepEqual((await db.query('select status from spaces')).rows, [{ status: 'pending' }, { status: 'pending' }]);
    await db.exec('alter table quotes drop constraint quotes_stale_check');
    const first = (await save(editorA, candidate(0))).rows[0].saved;
    await save(editorB, candidate(1));
    const changed = { ...candidate(0), config_json: { floorPlanVersionId: 'plan', widthMm: 720 }, updated_at: '2030-01-01T00:00:00Z' };
    const updated = (await save(editorB, changed, first.updated_at, { [first.id]: first.updated_at })).rows[0].saved;
    assert.equal(updated.config_json.widthMm, 720);
    assert.equal(updated.created_by, editorA);
    await assert.rejects(save(editorA, changed, first.updated_at, { [first.id]: first.updated_at }), /ROOM_MODULES_CHANGED/);
    assert.deepEqual((await db.query('select status from scene_versions')).rows, [{ status: 'stale' }]);
    assert.deepEqual((await db.query('select requirements_json from spaces')).rows,
      [{ requirements_json: { requiredFurniture: ['kitchen_base'] } }, { requirements_json: { requiredFurniture: ['kitchen_base'] } }]);
  } finally {
    await db.close();
  }
});
