export const ISOLATION_LEVELS = Object.freeze([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);

export function levelRank(level) {
  const rank = ISOLATION_LEVELS.indexOf(level);
  if (rank === -1) {
    throw new Error(`未知的隔离级别: ${level}`);
  }
  return rank;
}

export function isDowngrade(from, to) {
  return levelRank(to) < levelRank(from);
}
