import { it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initDatabase, getDb } from '../database.js';

it('the upgrade marks only hand-set roles as manual', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tendo-role-source-'));
  const file = path.join(dir, 'attendance.db');
  await initDatabase(file);
  let db = getDb();
  await db.exec(`ALTER TABLE users DROP COLUMN role_source`); // a database from before this column
  await db.run(`INSERT INTO roles (name, level, is_system) VALUES ('Coordinator', 'TEACHER', 0)`);
  await db.run(`INSERT INTO users (id, name, role, role_id) VALUES
    ('1','a','teacher',2), ('2','b','teacher',2), ('3','c','teacher',(SELECT id FROM roles WHERE name='Coordinator'))`);
  await db.run(`INSERT INTO audit_log (actor_id, action, entity_type, entity_id) VALUES ('9','role.assign','user','2'), ('9','role.sync','user','1')`);
  await db.close();

  await initDatabase(file);
  db = getDb();
  expect(await db.all('SELECT id, role_source s FROM users ORDER BY id')).toEqual([
    { id: '1', s: 'mis' }, { id: '2', s: 'manual' }, { id: '3', s: 'manual' },
  ]);
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
