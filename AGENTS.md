# 小陈待办 · 代码开发准则

本文件约束本仓库的全部代码（`src/` 的 TypeScript / React Native，以及 `server/` 的 Java）。
新增代码必须遵守；修改旧代码时，被修改的函数要顺手补齐注释。

## 准则

1. **代码简洁**：用最直接的方式表达意图。不写重复逻辑，不为「以后可能用到」提前抽象。
2. **不写没必要的兜底代码**：不要为了「万一」加空 `catch`、无意义的默认值、永远不会触发的分支。只有业务上真实可能发生的错误才处理。
3. **不要为了缩短代码量硬挤成一行**：不要把多个步骤压成一行或一个很长的表达式。宁可多写几行、起好变量名，也要让人一眼看懂。
4. **可读性优先**：命名说清用途；一个函数只做一件事；条件复杂时用早返回拆开；避免深层嵌套。
5. **所有函数必须有注释**：导出的函数、内部函数、React 组件、Java 的 Service / Mapper / Controller 方法都要有注释，说明它做什么、为什么这样做。简单函数也至少一句话。
6. **复杂函数要写详细注释**：涉及事务、并发、状态流转、HLC / 同步合并、软删除 / 垃圾箱、重试、缓存等逻辑，要写清前置条件、步骤、边界和注意点。
7. **复用的时机**：一个函数被**两个及以上**地方使用时，必须抽成独立函数放到合适的公共位置；只在一个地方使用时，就留在原地，不要提前抽函数。

## 示例

```ts
// 好：步骤清楚，读得出来在做什么
export async function restoreTodos(ids: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) return;

  const now = Date.now();
  const hlc = await nextHlc();

  await getSqlite().withTransactionAsync(async () => {
    for (const id of uniqueIds) {
      // ...
    }
  });
}

// 不好：为了短，把读取、判断、写入挤成一行，难以阅读和排查
const row = await getRow(id); if (row && row.deletedAt != null) await db.runAsync(...);
```

```ts
// 好：被两处以上使用的逻辑抽成函数
export function decodeDeletedName(name: string): string { ... }

// 不好：只在一个地方用，却提前抽成函数或文件，增加跳转成本
```

## 评审时看什么

- 每个函数是否有注释？复杂函数是否写清了步骤和边界？
- 有没有「为了安全」加的空 catch / 不会发生的分支？
- 有没有为省行数牺牲可读性的长表达式？
- 有没有重复实现两遍的逻辑？有就抽函数。
- 有没有只被用一次却过度封装的函数？有就放回调用处。
