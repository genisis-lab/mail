import { expect, it } from 'vitest';
import { all, get, openDb, run, splitStatements } from '../src/server/db/index';
import { migrations } from '../src/server/db/migrations';
import { retryOutbox } from '../src/server/mail/outbound';
import { nodeSqlDriver } from './sqlite';

it('keeps withdrawals and superseded deliveries terminal when upgrading an existing queue', () => {
  const migration = migrations.findIndex((script) => script.includes('ADD COLUMN cancelled_by'));
  expect(migration).toBeGreaterThan(0);
  const db = nodeSqlDriver(':memory:');
  db.exec('CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const script of migrations.slice(0, migration)) {
    db.transaction(() => splitStatements(script).forEach((sql) => db.exec(sql)));
  }
  db.run("INSERT INTO _meta (key, value) VALUES ('schema_version', ?)", [String(migration)]);
  db.exec(`
    INSERT INTO users (id, email, name, password_hash, created_at) VALUES (1, 'bob@wren.test', 'Bob', 'test', 1);
    INSERT INTO threads (id, user_id, subject, last_date, created_at) VALUES (1, 1, 'Draft', 1, 1);
    INSERT INTO messages (id, user_id, thread_id, folder, status, last_error, date, created_at) VALUES
      (1, 1, 1, 'drafts', 'draft', NULL, 1, 1),
      (2, 1, 1, 'sent', 'cancelled', 'Cancelled by administrator', 2, 2),
      (3, 1, 1, 'sent', 'sending', NULL, 3, 3);
    INSERT INTO outbox (id, kind, message_id, user_id, mail_from, recipients, raw_blob, status, last_error, next_attempt_at, created_at, updated_at) VALUES
      (1, 'user', 1, 1, 'bob@wren.test', '["admin@wren.test"]', 'a', 'cancelled', NULL, 1, 1, 1),
      (2, 'user', 2, 1, 'bob@wren.test', '["admin@wren.test"]', 'b', 'cancelled', NULL, 2, 2, 2),
      (3, 'user', 2, 1, 'bob@wren.test', '["admin@wren.test"]', 'c', 'cancelled', NULL, 3, 3, 3),
      (4, 'user', 3, 1, 'bob@wren.test', '["admin@wren.test"]', 'd', 'failed', 'Storage failed', 4, 4, 4);
  `);

  openDb(db);
  expect(all('SELECT cancelled_by FROM outbox ORDER BY id').map((row) => row.cancelled_by)).toEqual(['sender', 'sender', 'admin', null]);
  expect(retryOutbox(1, true)).toBe(false);
  expect(retryOutbox(2, true)).toBe(false);
  expect(retryOutbox(3)).toBe(false);
  expect(retryOutbox(3, true)).toBe(true);
  expect(get('SELECT status, last_error FROM messages WHERE id = 3')).toEqual({ status: 'failed', last_error: 'Storage failed' });
  expect(retryOutbox(4)).toBe(true);
  // A row restored from a pre-migration export has no marker. An unknown cancellation stays final.
  run("UPDATE outbox SET status = 'cancelled', cancelled_by = NULL WHERE id = 4");
  expect(retryOutbox(4, true)).toBe(false);
});
