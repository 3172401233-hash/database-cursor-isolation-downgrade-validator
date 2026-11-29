import { isDowngrade } from './levels.js';

export const CursorState = Object.freeze({
  OPEN: 'OPEN',
  PINNED: 'PINNED',
  BLOCKED: 'BLOCKED',
  INVALIDATED: 'INVALIDATED',
  EXHAUSTED: 'EXHAUSTED',
  CLOSED: 'CLOSED',
  ORPHANED: 'ORPHANED',
});

const TERMINAL_STATES = new Set([
  CursorState.BLOCKED,
  CursorState.INVALIDATED,
  CursorState.EXHAUSTED,
  CursorState.CLOSED,
  CursorState.ORPHANED,
]);

export const MUST_CLOSE_STATES = new Set([
  CursorState.PINNED,
  CursorState.BLOCKED,
  CursorState.INVALIDATED,
  CursorState.ORPHANED,
]);

export class SessionStateMachine {
  constructor() {
    this.txnId = 0;
    this.snapshotId = 0;
    this.isolation = null;
    this.inTransaction = false;
    this.cursors = new Map();
    this.stepCount = 0;
  }

  snapshot() {
    return {
      txnId: this.txnId,
      snapshotId: this.snapshotId,
      isolation: this.isolation,
      inTransaction: this.inTransaction,
    };
  }

  cursorView(cursor) {
    return {
      id: cursor.id,
      state: cursor.state,
      isolation: cursor.isolation,
      snapshotId: cursor.snapshotId,
      txnId: cursor.txnId,
      materialized: cursor.materialized,
      rowsRead: cursor.rowsRead,
      rowsTotal: cursor.rowsTotal,
    };
  }

  apply(event) {
    this.stepCount += 1;
    const risks = [];
    let allowed = null;
    const handler = this.handlers[event.type];
    if (!handler) {
      risks.push({ code: 'UNKNOWN_EVENT', message: `未知事件类型: ${event.type}` });
    } else {
      allowed = handler.call(this, event, risks);
    }
    const cursors = {};
    for (const [id, cursor] of this.cursors) {
      cursors[id] = this.cursorView(cursor);
    }
    return {
      step: this.stepCount,
      event,
      allowed,
      snapshot: this.snapshot(),
      cursors,
      risks,
    };
  }

  activeCursors() {
    return [...this.cursors.values()].filter(
      (c) => !TERMINAL_STATES.has(c.state) || c.state === CursorState.PINNED,
    );
  }

  restartTransaction(risks, code, message) {
    for (const cursor of this.cursors.values()) {
      if (cursor.state !== CursorState.CLOSED && cursor.state !== CursorState.ORPHANED) {
        if (!cursor.materialized && cursor.rowsRead > 0 && cursor.rowsRead < cursor.rowsTotal) {
          risks.push({
            code: 'UNRESUMABLE_CURSOR',
            cursorId: cursor.id,
            message:
              `游标 ${cursor.id} 需要物化但仅完成 ${cursor.rowsRead}/${cursor.rowsTotal} 行，` +
              '事务重开后不能假装可恢复，必须关闭并重新生成',
          });
        }
        cursor.state = CursorState.ORPHANED;
      }
    }
    this.txnId += 1;
    this.snapshotId += 1;
    risks.push({ code, message });
  }

  handlers = {
    begin(event, risks) {
      if (this.inTransaction) {
        this.restartTransaction(
          risks,
          'IMPLICIT_RESTART',
          '已有活动事务，begin 触发隐式事务重开，旧游标全部失效',
        );
      } else {
        this.txnId += 1;
        this.snapshotId += 1;
      }
      this.isolation = event.isolation ?? this.isolation ?? 'READ COMMITTED';
      this.inTransaction = true;
      return true;
    },

    open_cursor(event, risks) {
      if (!this.inTransaction) {
        risks.push({
          code: 'AUTO_BEGIN',
          message: '无活动事务，open_cursor 自动开启事务',
        });
        this.handlers.begin.call(this, {}, risks);
      }
      if (this.cursors.has(event.id)) {
        const existing = this.cursors.get(event.id);
        if (existing.state !== CursorState.CLOSED && existing.state !== CursorState.ORPHANED) {
          risks.push({
            code: 'DUPLICATE_CURSOR',
            cursorId: event.id,
            message: `游标 ${event.id} 已存在且未关闭`,
          });
        }
      }
      this.cursors.set(event.id, {
        id: event.id,
        query: event.query ?? null,
        rowsTotal: event.rowsTotal ?? 0,
        rowsRead: 0,
        materialized: Boolean(event.materialized),
        isolation: this.isolation,
        snapshotId: this.snapshotId,
        txnId: this.txnId,
        state: CursorState.OPEN,
      });
      return true;
    },

    fetch(event, risks) {
      const cursor = this.cursors.get(event.id);
      if (!cursor) {
        risks.push({ code: 'CURSOR_NOT_FOUND', cursorId: event.id, message: `游标 ${event.id} 不存在` });
        return false;
      }
      if (cursor.txnId !== this.txnId || cursor.state === CursorState.ORPHANED) {
        risks.push({
          code: 'ORPHANED_CURSOR_USE',
          cursorId: cursor.id,
          message:
            `游标 ${cursor.id} 属于已结束的事务/连接（txn ${cursor.txnId}，当前 txn ${this.txnId}），` +
            '事务重开必须生成新游标',
        });
        return false;
      }
      if (cursor.state === CursorState.BLOCKED) {
        risks.push({
          code: 'FETCH_BLOCKED_SNAPSHOT_MIX',
          cursorId: cursor.id,
          message:
            `游标 ${cursor.id} 在隔离级别降级前仅部分 fetch 且未物化，` +
            '继续读取会混用新旧快照，必须关闭',
        });
        return false;
      }
      if (cursor.state === CursorState.INVALIDATED) {
        risks.push({
          code: 'FETCH_AFTER_DDL',
          cursorId: cursor.id,
          message: `游标 ${cursor.id} 已被 DDL 事件失效，必须关闭`,
        });
        return false;
      }
      if (cursor.state === CursorState.CLOSED || cursor.state === CursorState.EXHAUSTED) {
        risks.push({
          code: 'FETCH_ON_FINISHED_CURSOR',
          cursorId: cursor.id,
          message: `游标 ${cursor.id} 已${cursor.state === CursorState.CLOSED ? '关闭' : '耗尽'}`,
        });
        return false;
      }
      if (cursor.state === CursorState.PINNED) {
        risks.push({
          code: 'FETCH_ON_PINNED_SNAPSHOT',
          cursorId: cursor.id,
          message:
            `游标 ${cursor.id} 在隔离级别 ${cursor.isolation} 下打开并已物化，` +
            `降级后仍按原快照读取（当前会话级别 ${this.isolation}），需显式确认`,
        });
      }
      const count = event.count ?? 1;
      cursor.rowsRead = Math.min(cursor.rowsTotal, cursor.rowsRead + count);
      if (cursor.rowsRead >= cursor.rowsTotal) {
        cursor.state = CursorState.EXHAUSTED;
      }
      return true;
    },

    set_isolation(event, risks) {
      const next = event.level;
      if (!this.inTransaction) {
        this.isolation = next;
        return true;
      }
      if (!isDowngrade(this.isolation, next)) {
        this.isolation = next;
        return true;
      }
      risks.push({
        code: 'ISOLATION_DOWNGRADE',
        from: this.isolation,
        to: next,
        message:
          `事务内隔离级别从 ${this.isolation} 降为 ${next}；` +
          '已打开游标不得无提示切换到新快照',
      });
      for (const cursor of this.activeCursors()) {
        if (cursor.materialized) {
          cursor.state = CursorState.PINNED;
          risks.push({
            code: 'CURSOR_PINNED',
            cursorId: cursor.id,
            message:
              `游标 ${cursor.id} 已物化，保留打开时快照（${cursor.isolation}），` +
              '后续 fetch 使用旧快照并附带提示',
          });
        } else if (cursor.rowsRead > 0) {
          cursor.state = CursorState.BLOCKED;
          risks.push({
            code: 'PARTIAL_FETCH_DOWNGRADE',
            cursorId: cursor.id,
            message:
              `游标 ${cursor.id} 需要物化但仅完成 ${cursor.rowsRead}/${cursor.rowsTotal} 行，` +
              '降级后继续 fetch 会混用快照，必须关闭',
          });
        } else {
          cursor.isolation = next;
          cursor.snapshotId = this.snapshotId;
          risks.push({
            code: 'CURSOR_REBOUND',
            cursorId: cursor.id,
            message: `游标 ${cursor.id} 尚未读取任何行，安全重绑定到 ${next}`,
          });
        }
      }
      this.isolation = next;
      return true;
    },

    statement_override(event, risks) {
      const cursor = this.cursors.get(event.cursorId);
      if (!cursor || cursor.txnId !== this.txnId) {
        risks.push({
          code: 'OVERRIDE_TARGET_MISSING',
          cursorId: event.cursorId,
          message: `语句级覆盖目标游标 ${event.cursorId} 不存在或已失效`,
        });
        return false;
      }
      if (!cursor.materialized && cursor.rowsRead > 0 && event.level !== cursor.isolation) {
        risks.push({
          code: 'STATEMENT_OVERRIDE_REJECTED',
          cursorId: cursor.id,
          message:
            `游标 ${cursor.id} 未物化且已读取 ${cursor.rowsRead} 行，` +
            `拒绝覆盖为 ${event.level}（会造成快照混用）`,
        });
        return false;
      }
      cursor.isolation = event.level;
      if (cursor.state === CursorState.PINNED && event.level === this.isolation) {
        cursor.state = CursorState.OPEN;
      }
      return true;
    },

    ddl(event, risks) {
      for (const cursor of this.activeCursors()) {
        if (cursor.materialized) {
          risks.push({
            code: 'DDL_MATERIALIZED_SAFE',
            cursorId: cursor.id,
            message: `DDL(${event.table ?? 'unknown'}) 不影响已物化游标 ${cursor.id}`,
          });
        } else {
          cursor.state = CursorState.INVALIDATED;
          risks.push({
            code: 'DDL_INVALIDATES_CURSOR',
            cursorId: cursor.id,
            message:
              `DDL(${event.table ?? 'unknown'}) 使未物化游标 ${cursor.id} 失效，必须关闭`,
          });
        }
      }
      return true;
    },

    reconnect(event, risks) {
      this.restartTransaction(
        risks,
        'RECONNECT_ORPHANS_CURSORS',
        '连接重建导致事务重开，所有旧游标失效，必须生成新游标',
      );
      return true;
    },

    restart(event, risks) {
      this.restartTransaction(
        risks,
        'RESTART_REQUIRES_NEW_CURSORS',
        '事务显式重开，旧游标全部失效，必须生成新游标',
      );
      return true;
    },

    commit(event, risks) {
      for (const cursor of this.cursors.values()) {
        if (cursor.state !== CursorState.ORPHANED) {
          cursor.state = CursorState.CLOSED;
        }
      }
      this.inTransaction = false;
      return true;
    },

    rollback(event, risks) {
      return this.handlers.commit.call(this, event, risks);
    },

    close_cursor(event, risks) {
      const cursor = this.cursors.get(event.id);
      if (!cursor) {
        risks.push({ code: 'CURSOR_NOT_FOUND', cursorId: event.id, message: `游标 ${event.id} 不存在` });
        return false;
      }
      cursor.state = CursorState.CLOSED;
      return true;
    },
  };
}
