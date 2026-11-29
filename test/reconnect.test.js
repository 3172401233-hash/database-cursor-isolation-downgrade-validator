import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditLog } from '../src/auditor.js';
import { CursorState, SessionStateMachine } from '../src/session.js';

describe('重连与事务重开', () => {
  it('重连后旧游标失效，fetch 被拒绝，必须使用新游标', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'READ COMMITTED' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 5, materialized: true });
    sm.apply({ type: 'fetch', id: 'c1', count: 2 });
    const reconnect = sm.apply({ type: 'reconnect' });
    assert.equal(reconnect.cursors.c1.state, CursorState.ORPHANED);
    assert.ok(reconnect.risks.some((r) => r.code === 'RECONNECT_ORPHANS_CURSORS'));
    assert.ok(reconnect.snapshot.txnId > reconnect.cursors.c1.txnId);
    const staleFetch = sm.apply({ type: 'fetch', id: 'c1', count: 1 });
    assert.equal(staleFetch.allowed, false);
    assert.ok(staleFetch.risks.some((r) => r.code === 'ORPHANED_CURSOR_USE'));
    sm.apply({ type: 'open_cursor', id: 'c2', rowsTotal: 5, materialized: true });
    const freshFetch = sm.apply({ type: 'fetch', id: 'c2', count: 1 });
    assert.equal(freshFetch.allowed, true);
  });

  it('需要物化但未完成的游标在重连后不能假装可恢复', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'READ COMMITTED' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 10, materialized: false });
    sm.apply({ type: 'fetch', id: 'c1', count: 3 });
    const reconnect = sm.apply({ type: 'reconnect' });
    const unresumable = reconnect.risks.find((r) => r.code === 'UNRESUMABLE_CURSOR');
    assert.equal(unresumable.cursorId, 'c1');
    assert.match(unresumable.message, /3\/10/);
  });

  it('显式事务重开生成新快照并使旧游标失效', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'READ COMMITTED' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 2, materialized: true });
    const before = sm.snapshot();
    const restart = sm.apply({ type: 'restart' });
    assert.ok(restart.risks.some((r) => r.code === 'RESTART_REQUIRES_NEW_CURSORS'));
    assert.ok(restart.snapshot.snapshotId > before.snapshotId);
    assert.equal(restart.cursors.c1.state, CursorState.ORPHANED);
  });

  it('审计器将孤儿游标列入必须关闭并记录一致性问题', () => {
    const report = auditLog([
      { type: 'begin', isolation: 'READ COMMITTED' },
      { type: 'open_cursor', id: 'c1', rowsTotal: 4, materialized: false },
      { type: 'fetch', id: 'c1', count: 1 },
      { type: 'reconnect' },
      { type: 'fetch', id: 'c1', count: 1 },
    ]);
    const orphaned = report.mustClose.find((c) => c.cursorId === 'c1');
    assert.equal(orphaned.state, CursorState.ORPHANED);
    assert.ok(report.issues.some((i) => i.code === 'UNRESUMABLE_CURSOR'));
    assert.ok(report.issues.some((i) => i.code === 'ORPHANED_CURSOR_USE'));
  });
});
