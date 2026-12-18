/** 软删除名称使用的分隔符，与 Java 端保持一致。 */
const SEPARATOR = '\u001F';

/**
 * 给软删除的类型 / 待办名称追加「分隔符 + id」。
 * MySQL 没有部分唯一索引，服务端靠改名让垃圾箱里的类型不占用原名称；
 * 客户端采用同一约定，保证 push 的 payload 与拉回来的数据一致。
 */
export function encodeDeletedName(name: string, id: string): string {
  if (name.includes(SEPARATOR)) return name;
  return `${name}${SEPARATOR}${id}`;
}

/** 去掉软删除时追加的分隔符与 id，还原原始名称；没有分隔符时原样返回。 */
export function decodeDeletedName(name: string): string {
  const index = name.indexOf(SEPARATOR);
  if (index < 0) return name;
  return name.slice(0, index);
}
