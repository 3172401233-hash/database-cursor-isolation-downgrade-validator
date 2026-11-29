import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditLog } from '../src/auditor.js';
import { CursorState, SessionStateMachine } from '../src/session.js';

describe('部分 fetch 与物化', () => {
  it('未物化且部分 fetch 的游标在降级后被阻止继续读取', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'REPEATABLE READ' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 10, materialized: false });
    sm.apply({ type: 'fetch', id: 'c1', count: 4 });
    const downgrade = sm.apply({ type: 'set_isolation', level: 'READ COMMITTED' });
    assert.equal(downgrade.cursors.c1.state, CursorState.BLOCKED);
    assert.ok(downgrade.risks.some((r) => r.code === 'PARTIAL_FETCH_DOWNGRADE'));
    const fetch = sm.apply({ type: 'fetch', id: 'c1', count: 1 });
    assert.equal(fetch.allowed, false);
    assert.ok(fetch.risks.some((r) => r.code === 'FETCH_BLOCKED_SNAPSHOT_MIX'));
    assert.equal(fetch.cursors.c1.rowsRead, 4);
  });

  it('未物化但未读取任何行的游标可安全重绑定到新级别', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'SERIALIZABLE' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 3, materialized: false });
    const downgrade = sm.apply({ type: 'set_isolation', level: 'READ COMMITTED' });
    assert.equal(downgrade.cursors.c1.state, CursorState.OPEN);
    assert.equal(downgrade.cursors.c1.isolation, 'READ COMMITTED');
    assert.ok(downgrade.risks.some((r) => r.code === 'CURSOR_REBOUND'));
  });

  it('未物化且已部分读取的游标拒绝语句级覆盖', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'REPEATABLE READ' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 5, materialized: false });
    sm.apply({ type: 'fetch', id: 'c1', count: 2 });
    const override = sm.apply({
      type: 'statement_override',
      cursorId: 'c1',
      level: 'READ COMMITTED',
    });
    assert.equal(override.allowed, false);
    assert.ok(override.risks.some((r) => r.code === 'STATEMENT_OVERRIDE_REJECTED'));
    assert.equal(override.cursors.c1.isolation, 'REPEATABLE READ');
  });

  it('审计器将部分 fetch 的未物化游标列入必须关闭', () => {
    const report = auditLog([
      { type: 'begin', isolation: 'REPEATABLE READ' },
      { type: 'open_cursor', id: 'c1', rowsTotal: 6, materialized: false },
      { type: 'fetch', id: 'c1', count: 2 },
      { type: 'set_isolation', level: 'READ COMMITTED' },
    ]);
    const blocked = report.mustClose.find((c) => c.cursorId === 'c1');
    assert.equal(blocked.state, CursorState.BLOCKED);
    assert.equal(blocked.rowsRead, 2);
    assert.equal(blocked.rowsTotal, 6);
    assert.ok(report.issues.some((i) => i.code === 'PARTIAL_FETCH_DOWNGRADE'));
  });
});
