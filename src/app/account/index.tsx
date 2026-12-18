import { useRouter } from 'expo-router';
import { RefreshCw } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { PageHeader } from '@/components/ui/PageHeader';
import { Screen } from '@/components/ui/Screen';
import { formatDateTime } from '@/lib/date';
import { formatSyncStatus } from '@/lib/sync-status';
import { useAccountStore } from '@/stores/account';
import { useSyncStore } from '@/stores/sync';
import { useToastStore } from '@/stores/toast';
import { logoutAndCloseAccount } from '@/sync/account';
import { refreshSyncState, syncNow } from '@/sync/engine';
import { getGuestImportSummary, importGuestData, markGuestImported } from '@/sync/guest-import';
import { colors, radius, spacing, typography } from '@/theme';

/** 账户与同步页：查看登录账户、同步状态，手动同步 / 导入游客数据 / 退出登录。 */
export default function AccountScreen() {
  const router = useRouter();
  const toast = useToastStore();
  const username = useAccountStore((state) => state.username);
  const userId = useAccountStore((state) => state.userId);
  const syncState = useSyncStore();

  const [busy, setBusy] = useState<'sync' | 'import' | 'logout' | null>(null);

  useEffect(() => {
    void refreshSyncState();
  }, []);

  /** 手动触发一次同步，并按结果提示。 */
  const handleSync = async () => {
    setBusy('sync');
    try {
      const ok = await syncNow();
      toast.show({ message: ok ? '同步完成' : '同步失败，请稍后重试' });
    } finally {
      setBusy(null);
    }
  };

  /** 二次确认后把游客库里的 live 数据合并导入当前账户，并等待推送完成。 */
  const handleImport = async () => {
    if (!userId) return;

    const summary = await getGuestImportSummary(userId);
    if (!summary.hasData || !summary.needsPrompt) {
      toast.show({ message: '没有新的游客数据可导入' });
      return;
    }

    const confirmed = await new Promise<boolean>((resolve) => {
      Alert.alert(
        '导入本机游客数据',
        `将导入 ${summary.todoCount} 条待办、${summary.typeCount} 个类型到当前账户。同名类型会复用云端已有的，游客垃圾箱和设置不会导入。`,
        [
          { text: '取消', style: 'cancel', onPress: () => resolve(false) },
          { text: '合并导入', onPress: () => resolve(true) },
        ]
      );
    });
    if (!confirmed) return;

    setBusy('import');
    try {
      const result = await importGuestData(userId);
      const ok = await syncNow();
      if (ok) {
        await markGuestImported(userId);
        toast.show({
          message: `已合并导入 ${result.todoCount} 条待办、${result.typeCount} 个类型`,
        });
      } else {
        toast.show({ message: '已加入待上传队列，稍后会自动同步' });
      }
    } catch (error) {
      Alert.alert(
        '导入失败',
        error instanceof Error ? error.message : '请稍后重试'
      );
    } finally {
      setBusy(null);
    }
  };

  /** 执行退出：取消通知 → 吊销 refresh token → 切回游客库（可选删除账户缓存）。 */
  const performLogout = async (deleteLocalData: boolean) => {
    setBusy('logout');
    try {
      await logoutAndCloseAccount(deleteLocalData);
      toast.show({ message: '已退出登录' });
      router.back();
    } catch (error) {
      setBusy(null);
      Alert.alert(
        '退出失败',
        error instanceof Error ? error.message : '请稍后重试'
      );
    }
  };

  /** 退出登录二次确认：提供「保留本机账户数据」与「退出并删除本机缓存」两个选项。 */
  const confirmLogout = () => {
    Alert.alert(
      '退出登录',
      '本机账户数据默认保留，方便下次快速登录；也可以同时删除本机缓存。',
      [
        { text: '取消', style: 'cancel' },
        { text: '退出登录', onPress: () => void performLogout(false) },
        {
          text: '退出并删除本机缓存',
          style: 'destructive',
          onPress: () => void performLogout(true),
        },
      ]
    );
  };

  if (!userId) {
    return (
      <Screen>
        <PageHeader onBack={() => router.back()} title="账户与同步" />
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>当前未登录</Text>
          <Text style={styles.emptyText}>登录后即可在多台设备之间同步待办。</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.replace('/account/login')}
            style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}>
            <Text style={styles.primaryText}>去登录</Text>
          </Pressable>
        </View>
      </Screen>
    );
  }

  const statusText = formatSyncStatus(syncState);

  return (
    <Screen>
      <PageHeader onBack={() => router.back()} title="账户与同步" />

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.card}>
          <Text style={styles.label}>当前账户</Text>
          <Text style={styles.username}>{username}</Text>
          <Text style={styles.userId}>{`用户 ID：${userId}`}</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.label}>同步状态</Text>
          <Text
            style={[
              styles.status,
              syncState.lastError ? styles.statusError : styles.statusNormal,
            ]}>
            {statusText}
          </Text>
          <Text style={styles.meta}>
            {syncState.lastSyncedAt
              ? `上次同步：${formatDateTime(syncState.lastSyncedAt)}`
              : '尚未完成首次同步'}
          </Text>
          <Text style={styles.meta}>{`待上传：${syncState.pendingCount} 条`}</Text>

          <Pressable
            accessibilityRole="button"
            disabled={busy != null || syncState.syncing}
            onPress={() => void handleSync()}
            style={({ pressed }) => [
              styles.secondaryButton,
              (busy != null || syncState.syncing) && styles.disabled,
              pressed && styles.pressed,
            ]}>
            {busy === 'sync' || syncState.syncing ? (
              <ActivityIndicator color={colors.primary} size="small" />
            ) : (
              <RefreshCw color={colors.primary} size={16} strokeWidth={2.2} />
            )}
            <Text style={styles.secondaryText}>
              {syncState.syncing ? '同步中…' : '立即同步'}
            </Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text style={styles.label}>本机游客数据</Text>
          <Text style={styles.meta}>
            登录前的游客待办和自定义类型可以合并到当前账户；游客垃圾箱与设置不会导入。
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={busy != null || syncState.syncing}
            onPress={() => void handleImport()}
            style={({ pressed }) => [
              styles.secondaryButton,
              (busy != null || syncState.syncing) && styles.disabled,
              pressed && styles.pressed,
            ]}>
            {busy === 'import' ? (
              <ActivityIndicator color={colors.primary} size="small" />
            ) : null}
            <Text style={styles.secondaryText}>导入本机游客数据</Text>
          </Pressable>
        </View>

        <Pressable
          accessibilityRole="button"
          disabled={busy != null}
          onPress={confirmLogout}
          style={({ pressed }) => [
            styles.logoutButton,
            busy === 'logout' && styles.disabled,
            pressed && styles.pressed,
          ]}>
          {busy === 'logout' ? (
            <ActivityIndicator color={colors.danger} size="small" />
          ) : (
            <Text style={styles.logoutText}>退出登录</Text>
          )}
        </Pressable>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: spacing.xl,
    paddingBottom: spacing.xxxl,
    gap: spacing.lg,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.xs,
  },
  label: {
    ...typography.label,
    color: colors.textMuted,
  },
  username: {
    ...typography.heading,
    color: colors.text,
    marginTop: spacing.xs,
  },
  userId: {
    ...typography.label,
    color: colors.textMuted,
    marginTop: spacing.xs,
  },
  status: {
    ...typography.bodyStrong,
    marginTop: spacing.xs,
  },
  statusNormal: {
    color: colors.success,
  },
  statusError: {
    color: colors.danger,
  },
  meta: {
    ...typography.caption,
    color: colors.textSecondary,
    lineHeight: 20,
  },
  secondaryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    marginTop: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.primarySoft,
  },
  secondaryText: {
    ...typography.captionStrong,
    color: colors.primary,
  },
  primaryButton: {
    marginTop: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
  },
  primaryText: {
    ...typography.bodyStrong,
    color: colors.white,
  },
  logoutButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  logoutText: {
    ...typography.bodyStrong,
    color: colors.danger,
  },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.xxxl,
    gap: spacing.sm,
  },
  emptyTitle: {
    ...typography.heading,
    color: colors.text,
  },
  emptyText: {
    ...typography.caption,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  disabled: {
    opacity: 0.5,
  },
  pressed: {
    opacity: 0.8,
  },
});
