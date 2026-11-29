import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditLog } from '../src/auditor.js';
import { CursorState, SessionStateMachine } from '../src/session.js';

describe('DDL 事件', () => {
  it('DDL 使未物化游标失效，后续 fetch 被拒绝', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'READ COMMITTED' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 5, materialized: false });
    sm.apply({ type: 'fetch', id: 'c1', count: 1 });
    const ddl = sm.apply({ type: 'ddl', table: 'orders' });
    assert.equal(ddl.cursors.c1.state, CursorState.INVALIDATED);
    assert.ok(ddl.risks.some((r) => r.code === 'DDL_INVALIDATES_CURSOR'));
    const fetch = sm.apply({ type: 'fetch', id: 'c1', count: 1 });
    assert.equal(fetch.allowed, false);
    assert.ok(fetch.risks.some((r) => r.code === 'FETCH_AFTER_DDL'));
  });

  it('DDL 不影响已物化游标', () => {
    const sm = new SessionStateMachine();
    sm.apply({ type: 'begin', isolation: 'READ COMMITTED' });
    sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 2, materialized: true });
    const ddl = sm.apply({ type: 'ddl', table: 'orders' });
    assert.equal(ddl.cursors.c1.state, CursorState.OPEN);
    assert.ok(ddl.risks.some((r) => r.code === 'DDL_MATERIALIZED_SAFE'));
    const fetch = sm.apply({ type: 'fetch', id: 'c1', count: 1 });
    assert.equal(fetch.allowed, true);
  });

  it('审计器报告 DDL 失效游标为必须关闭', () => {
    const report = auditLog([
      { type: 'begin', isolation: 'READ COMMITTED' },
      { type: 'open_cursor', id: 'c1', rowsTotal: 3, materialized: false },
      { type: 'ddl', table: 'orders' },
    ]);
    const invalid = report.mustClose.find((c) => c.cursorId === 'c1');
    assert.equal(invalid.state, CursorState.INVALIDATED);
    assert.ok(report.issues.some((i) => i.code === 'DDL_INVALIDATES_CURSOR'));
  });
});
