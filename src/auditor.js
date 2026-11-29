import { MUST_CLOSE_STATES, SessionStateMachine } from './session.js';

const MUST_CLOSE_REASONS = {
  PINNED: '游标保留在降级前的旧快照上，需要显式确认后关闭或重建',
  BLOCKED: '未物化游标在降级前仅部分 fetch，继续读取会混用快照',
  INVALIDATED: 'DDL 事件使未物化游标失效',
  ORPHANED: '事务重开/重连使游标失效，必须生成新游标',
};

export function auditLog(events) {
  const machine = new SessionStateMachine();
  const steps = events.map((event) => machine.apply(event));

  const issues = [];
  for (const step of steps) {
    for (const risk of step.risks) {
      issues.push({ step: step.step, ...risk });
    }
  }

  const mustClose = [];
  for (const cursor of machine.cursors.values()) {
    if (MUST_CLOSE_STATES.has(cursor.state)) {
      mustClose.push({
        cursorId: cursor.id,
        state: cursor.state,
        reason: MUST_CLOSE_REASONS[cursor.state],
        rowsRead: cursor.rowsRead,
        rowsTotal: cursor.rowsTotal,
        materialized: cursor.materialized,
      });
    }
  }

  return {
    steps,
    issues,
    mustClose,
    finalSnapshot: machine.snapshot(),
  };
}
