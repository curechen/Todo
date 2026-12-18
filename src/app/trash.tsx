import { useFocusEffect, useRouter } from 'expo-router';
import { RotateCcw, Trash2 } from 'lucide-react-native';
import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { EmptyState } from '@/components/ui/EmptyState';
import { PageHeader } from '@/components/ui/PageHeader';
import { Screen } from '@/components/ui/Screen';
import {
  clearTrash,
  listTrashItems,
  purgeExpiredTrash,
  purgeTrashTodo,
  purgeTrashTypeBatch,
  restoreTodos,
  restoreTypeSubtree,
  TRASH_RETENTION_MS,
  type TrashItem,
} from '@/db';
import { formatDateTime } from '@/lib/date';
import { useDataVersion } from '@/stores/data-version';
import { useToastStore } from '@/stores/toast';
import { colors, radius, spacing, typography } from '@/theme';

const DAY_MS = 24 * 60 * 60 * 1000;

interface TrashRowProps {
  item: TrashItem;
  onRestore: (item: TrashItem) => void;
  onPurge: (item: TrashItem) => void;
}

/** 垃圾箱单行：名称、来源/状态、剩余天数，以及恢复 / 永久删除操作。 */
function TrashRow({ item, onRestore, onPurge }: TrashRowProps) {
  const remainingDays = Math.max(
    1,
    Math.ceil((item.deletedAt + TRASH_RETENTION_MS - Date.now()) / DAY_MS)
  );

  const meta =
    item.kind === 'todo'
      ? `${item.typeName} · ${item.completedAt != null ? '已完成' : '未完成'}`
      : `类型组 · ${item.typeCount} 个类型 · ${item.todoCount} 条待办`;

  return (
    <View style={styles.row}>
      <View style={styles.rowHeader}>
        <Text numberOfLines={1} style={styles.rowTitle}>
          {item.name}
        </Text>
        {item.kind === 'typeBatch' ? (
          <View style={styles.tag}>
            <Text style={styles.tagText}>类型</Text>
          </View>
        ) : null}
      </View>

      <Text style={styles.rowMeta}>{meta}</Text>
      <Text style={styles.rowTime}>
        {`删除于 ${formatDateTime(item.deletedAt)} · 剩余 ${remainingDays} 天`}
      </Text>

      <View style={styles.rowActions}>
        <Pressable
          accessibilityRole="button"
          onPress={() => onRestore(item)}
          style={({ pressed }) => [styles.restoreButton, pressed && styles.pressed]}>
          <RotateCcw color={colors.primary} size={15} strokeWidth={2.2} />
          <Text style={styles.restoreText}>恢复</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          hitSlop={8}
          onPress={() => onPurge(item)}
          style={({ pressed }) => [styles.purgeButton, pressed && styles.pressed]}>
          <Text style={styles.purgeText}>永久删除</Text>
        </Pressable>
      </View>
    </View>
  );
}

export default function TrashScreen() {
  const router = useRouter();
  const version = useDataVersion((state) => state.version);
  const bump = useDataVersion((state) => state.bump);
  const toast = useToastStore();

  const [items, setItems] = useState<TrashItem[]>([]);
  const [loading, setLoading] = useState(true);

  // 每次进入垃圾箱或数据变化时：先清掉超过 7 天的，再刷新列表。
  useFocusEffect(
    useCallback(() => {
      let active = true;
      setLoading(true);

      purgeExpiredTrash()
        .then(() => listTrashItems())
        .then((next) => {
          if (!active) return;
          setItems(next);
        })
        .catch(() => {
          if (!active) return;
          useToastStore.getState().show({ message: '读取垃圾箱失败，请重试' });
        })
        .finally(() => {
          if (active) setLoading(false);
        });

      return () => {
        active = false;
      };
    }, [version])
  );

  /** 恢复一条待办或一个类型批次，并刷新页面。 */
  const handleRestore = async (item: TrashItem) => {
    try {
      if (item.kind === 'todo') {
        await restoreTodos([item.id]);
        toast.show({ message: '已恢复 1 条待办' });
      } else {
        const result = await restoreTypeSubtree(item.batchId);
        toast.show({
          message: result.renamed
            ? '类型已恢复，重名项已自动改名'
            : `已恢复「${item.name}」及 ${item.todoCount} 条待办`,
        });
      }
      bump();
    } catch (error) {
      Alert.alert(
        '恢复失败',
        error instanceof Error ? error.message : '请稍后重试'
      );
    }
  };

  /** 永久删除一条待办或一个类型批次。 */
  const handlePurge = async (item: TrashItem) => {
    try {
      if (item.kind === 'todo') {
        await purgeTrashTodo(item.id);
      } else {
        await purgeTrashTypeBatch(item.batchId);
      }
      bump();
      toast.show({ message: '已永久删除' });
    } catch {
      toast.show({ message: '删除失败，请重试' });
    }
  };

  /** 二次确认后永久删除某一条垃圾箱内容。 */
  const confirmPurge = (item: TrashItem) => {
    const label = item.kind === 'todo' ? `「${item.name}」` : `「${item.name}」类型组`;

    Alert.alert('永久删除', `确定永久删除${label}？删除后无法恢复。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '永久删除',
        style: 'destructive',
        onPress: () => {
          void handlePurge(item);
        },
      },
    ]);
  };

  /** 清空整个垃圾箱。 */
  const handleClear = async () => {
    try {
      await clearTrash();
      bump();
      toast.show({ message: '垃圾箱已清空' });
    } catch {
      toast.show({ message: '清空失败，请重试' });
    }
  };

  /** 二次确认后清空整个垃圾箱。 */
  const confirmClear = () => {
    Alert.alert(
      '清空垃圾箱',
      `确定永久删除垃圾箱中的 ${items.length} 项内容？此操作无法恢复。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清空',
          style: 'destructive',
          onPress: () => {
            void handleClear();
          },
        },
      ]
    );
  };

  const expiringSoon = items.filter(
    (item) => item.deletedAt + TRASH_RETENTION_MS - Date.now() <= DAY_MS
  ).length;

  return (
    <Screen>
      <PageHeader
        onBack={() => router.back()}
        right={
          items.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={confirmClear}
              style={({ pressed }) => [styles.clearButton, pressed && styles.pressed]}>
              <Text style={styles.clearText}>清空</Text>
            </Pressable>
          ) : undefined
        }
        subtitle={loading ? undefined : `${items.length} 项`}
        title="垃圾箱"
      />

      {loading ? (
        <View style={styles.centered}>
          <ActivityIndicator color={colors.primary} />
        </View>
      ) : items.length === 0 ? (
        <EmptyState
          description="删除的待办和类型会在这里保留 7 天"
          icon={Trash2}
          title="垃圾箱是空的"
        />
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}>
          <View style={styles.banner}>
            <Text style={styles.bannerText}>
              删除的待办和类型会保留 7 天，到期自动清除。
            </Text>
          </View>

          {expiringSoon > 0 ? (
            <Text style={styles.warning}>
              {`有 ${expiringSoon} 项将在 24 小时内清除`}
            </Text>
          ) : null}

          {items.map((item) => (
            <TrashRow
              key={item.kind === 'todo' ? `todo-${item.id}` : `batch-${item.batchId}`}
              item={item}
              onPurge={confirmPurge}
              onRestore={(target) => {
                void handleRestore(target);
              }}
            />
          ))}
        </ScrollView>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: spacing.xl,
    paddingBottom: spacing.xxxl,
    gap: spacing.sm,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  clearText: {
    ...typography.captionStrong,
    color: colors.danger,
  },
  banner: {
    backgroundColor: colors.primarySoft,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginBottom: spacing.xs,
  },
  bannerText: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  warning: {
    ...typography.captionStrong,
    color: colors.warning,
    paddingHorizontal: spacing.xs,
  },
  row: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.xs,
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  rowTitle: {
    ...typography.bodyStrong,
    color: colors.text,
    flex: 1,
  },
  tag: {
    borderRadius: radius.sm,
    backgroundColor: colors.primarySoft,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  tagText: {
    ...typography.label,
    color: colors.primary,
  },
  rowMeta: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  rowTime: {
    ...typography.caption,
    color: colors.textMuted,
  },
  rowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  restoreButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: radius.sm,
    backgroundColor: colors.primarySoft,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  restoreText: {
    ...typography.captionStrong,
    color: colors.primary,
  },
  purgeButton: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 6,
  },
  purgeText: {
    ...typography.caption,
    color: colors.danger,
  },
  pressed: {
    opacity: 0.75,
  },
});
