# database-cursor-isolation-downgrade-validator

验证游标隔离级别降级、快照和会话状态。

> **注意：本仓库中的所有事务、游标、快照均为内存中的模拟，不连接任何真实数据库。**
> 状态机与审计器仅用于验证一致性规则与事件语义。

## 组成

- `src/levels.js` — 隔离级别定义与排序（READ UNCOMMITTED < READ COMMITTED < REPEATABLE READ < SERIALIZABLE）
- `src/session.js` — `SessionStateMachine`：逐步应用会话事件，决定后续 fetch 是否允许，
  每步输出可见快照、游标状态和一致性风险
- `src/auditor.js` — `auditLog(events)`：重放保存的会话日志，汇总必须关闭的游标与一致性问题

## 事件类型

| 事件 | 字段 | 说明 |
| --- | --- | --- |
| `begin` | `isolation` | 开启事务，生成新快照 |
| `open_cursor` | `id`, `rowsTotal`, `materialized` | 在当前快照下打开游标 |
| `fetch` | `id`, `count` | 读取行，状态机判定是否允许 |
| `set_isolation` | `level` | 修改事务隔离级别 |
| `statement_override` | `cursorId`, `level` | 语句级隔离覆盖 |
| `ddl` | `table` | DDL 事件，使未物化游标失效 |
| `reconnect` / `restart` | — | 事务重开，旧游标全部失效 |
| `commit` / `rollback` / `close_cursor` | — | 结束事务 / 关闭游标 |

## 一致性规则

- **降级不无提示生效**：事务内降低隔离级别时，已物化游标钉住（PINNED）打开时的旧快照，
  后续 fetch 允许但附带 `FETCH_ON_PINNED_SNAPSHOT` 提示。
- **部分 fetch 不可假装可恢复**：需要物化但未完成的游标在降级后被 BLOCKED，
  继续读取会混用新旧快照；重连后标记 `UNRESUMABLE_CURSOR`，必须关闭重建。
- **事务重开必须生成新游标**：`reconnect`/`restart` 使旧游标成为 ORPHANED，
  使用旧游标 fetch 触发 `ORPHANED_CURSOR_USE` 并被拒绝。
- **DDL 失效未物化游标**：未物化游标被 INVALIDATED，已物化游标不受影响。

## 使用

```js
import { SessionStateMachine, auditLog } from './src/index.js';

const sm = new SessionStateMachine();
sm.apply({ type: 'begin', isolation: 'SERIALIZABLE' });
sm.apply({ type: 'open_cursor', id: 'c1', rowsTotal: 10, materialized: false });
sm.apply({ type: 'fetch', id: 'c1', count: 4 });
const step = sm.apply({ type: 'set_isolation', level: 'READ COMMITTED' });
// step.snapshot / step.cursors / step.risks

const report = auditLog([/* 保存的会话事件日志 */]);
// report.mustClose / report.issues / report.steps
```

## 测试

```sh
node --test
```

覆盖隔离级别降级、部分 fetch、DDL 和重连四类场景（Node.js 24.16.0）。
