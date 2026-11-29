import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditLog } from '../src/auditor.js';
import { CursorState, SessionStateMachine } from '../src/session.js';

describe('隔离级别降级', () => {
  it('已物化游标在降级后钉住旧快照，fetch 允许但带提示', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'SERIALIZABLE' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 5, materialized: true });
    sm.apply({ type: 'fetch', id: 'c1', count: 2 });
    const downgrade = sm.apply({ type: 'set_isolation', level: 'READ COMMITTED' });
    assert.equal(downgrade.snapshot.isolation, 'READ COMMITTED');
    assert.equal(downgrade.cursors.c1.state, CursorState.PINNED);
    assert.equal(downgrade.cursors.c1.isolation, 'SERIALIZABLE');
    assert.ok(downgrade.risks.some((r) => r.code === 'ISOLATION_DOWNGRADE'));
    assert.ok(downgrade.risks.some((r) => r.code === 'CURSOR_PINNED'));
    const fetch = sm.apply({ type: 'fetch', id: 'c1', count: 1 });
    assert.equal(fetch.allowed, true);
    assert.equal(fetch.cursors.c1.rowsRead, 3);
    assert.ok(fetch.risks.some((r) => r.code === 'FETCH_ON_PINNED_SNAPSHOT'));
  });

  it('降级不能无提示改变已打开游标的快照', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'REPEATABLE READ' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 3, materialized: true });
    const step = sm.apply({ type: 'set_isolation', level: 'READ UNCOMMITTED' });
    assert.equal(step.cursors.c1.isolation, 'REPEATABLE READ');
    assert.notEqual(step.cursors.c1.state, CursorState.OPEN);
  });

  it('语句级覆盖可解除已物化游标的钉住状态', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'SERIALIZABLE' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 2, materialized: true });
    sm.apply({ type: 'set_isolation', level: 'READ COMMITTED' });
    const override = sm.apply({
      type: 'statement_override',
      cursorId: 'c1',
      level: 'READ COMMITTED',
    });
    assert.equal(override.allowed, true);
    assert.equal(override.cursors.c1.state, CursorState.OPEN);
  });

  it('审计器汇总降级产生的必须关闭游标与一致性问题', () => {
    const report = auditLog([
      { type: 'begin', isolation: 'SERIALIZABLE' },
      { type: 'open_cursor', id: 'c1', rowsTotal: 4, materialized: true },
      { type: 'fetch', id: 'c1', count: 1 },
      { type: 'set_isolation', level: 'READ COMMITTED' },
      { type: 'fetch', id: 'c1', count: 1 },
    ]);
    assert.ok(report.issues.some((i) => i.code === 'ISOLATION_DOWNGRADE'));
    assert.ok(report.issues.some((i) => i.code === 'FETCH_ON_PINNED_SNAPSHOT'));
    const pinned = report.mustClose.find((c) => c.cursorId === 'c1');
    assert.equal(pinned.state, CursorState.PINNED);
    assert.equal(report.finalSnapshot.isolation, 'READ COMMITTED');
  });
});
