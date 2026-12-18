import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { PageHeader } from '@/components/ui/PageHeader';
import { Screen } from '@/components/ui/Screen';
import { useSyncStore } from '@/stores/sync';
import { useToastStore } from '@/stores/toast';
import { loginAndOpenAccount, registerAndOpenAccount } from '@/sync/account';
import { syncNow } from '@/sync/engine';
import { getGuestImportSummary, importGuestData, markGuestImported } from '@/sync/guest-import';
import { getServerUrl, saveServerUrl } from '@/sync/secure-storage';
import { colors, radius, spacing, typography } from '@/theme';

type AuthMode = 'login' | 'register';

const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,24}$/;

/** 登录 / 注册页：校验表单 → 登录 → 切账户库 → 首次同步 → 询问是否合并游客数据。 */
export default function LoginScreen() {
  const router = useRouter();
  const toast = useToastStore();

  const [mode, setMode] = useState<AuthMode>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    getServerUrl()
      .then((url) => {
        if (mounted) setServerUrl(url);
      })
      .catch(() => {
        // 读不到已保存地址时保留空输入，用户手动填写即可。
      });
    return () => {
      mounted = false;
    };
  }, []);

  /** 校验表单；返回给用户看的错误文案，通过时返回 null。 */
  const validateForm = (): string | null => {
    if (!USERNAME_PATTERN.test(username.trim())) {
      return '账户名需为 3-24 位字母、数字或下划线';
    }
    if (password.length < 8 || password.length > 64) {
      return '密码需为 8-64 位';
    }
    if (mode === 'register' && email.trim() && !email.includes('@')) {
      return '邮箱格式不正确';
    }
    if (!/^https?:\/\//.test(serverUrl.trim())) {
      return '服务器地址需以 http:// 或 https:// 开头';
    }
    return null;
  };

  /** 登录成功且同步完成后，询问是否把游客库数据合并导入当前账户。 */
  const askGuestImport = async (userId: string): Promise<void> => {
    const summary = await getGuestImportSummary(userId);
    if (!summary.needsPrompt) {
      router.back();
      return;
    }

    const message = `检测到本机有 ${summary.todoCount} 条待办、${summary.typeCount} 个类型，是否合并到当前账户？`;
    const shouldImport = await new Promise<boolean>((resolve) => {
      Alert.alert('合并本机游客数据', message, [
        { text: '暂不', style: 'cancel', onPress: () => resolve(false) },
        { text: '合并导入', onPress: () => resolve(true) },
      ]);
    });

    if (!shouldImport) {
      router.back();
      return;
    }

    setLoading(true);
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
      router.back();
    } catch (importError) {
      setLoading(false);
      Alert.alert(
        '合并导入失败',
        importError instanceof Error ? importError.message : '请稍后重试'
      );
    }
  };

  /** 提交登录 / 注册：切库并首次同步后，按需弹出游客合并提示。 */
  const handleSubmit = async () => {
    const validationError = validateForm();
    if (validationError) {
      setError(validationError);
      return;
    }

    setError(null);
    setLoading(true);

    try {
      await saveServerUrl(serverUrl);
      const session =
        mode === 'login'
          ? await loginAndOpenAccount(username.trim(), password)
          : await registerAndOpenAccount(username.trim(), password, email.trim() || undefined);

      const synced = await syncNow();
      setLoading(false);

      if (!synced) {
        Alert.alert(
          '已登录，但首次同步失败',
          useSyncStore.getState().lastError ?? '请稍后到「账户与同步」里重试。',
          [{ text: '知道了', onPress: () => router.back() }]
        );
        return;
      }

      await askGuestImport(session.userId);
    } catch (submitError) {
      setLoading(false);
      setError(submitError instanceof Error ? submitError.message : '操作失败，请稍后重试');
    }
  };

  /** 切换登录 / 注册模式时清空错误提示。 */
  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
  };

  return (
    <Screen>
      <PageHeader onBack={() => router.back()} title="登录同步" />

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}>
        <Text style={styles.heroTitle}>多设备同步待办</Text>
        <Text style={styles.heroText}>
          登录后数据保存在你的账户里，换设备登录即可继续。登录前的本机游客数据可以选择合并导入。
        </Text>

        <View style={styles.modeRow}>
          <Pressable
            accessibilityRole="button"
            onPress={() => switchMode('login')}
            style={[styles.modeButton, mode === 'login' && styles.modeButtonActive]}>
            <Text style={[styles.modeText, mode === 'login' && styles.modeTextActive]}>登录</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => switchMode('register')}
            style={[styles.modeButton, mode === 'register' && styles.modeButtonActive]}>
            <Text style={[styles.modeText, mode === 'register' && styles.modeTextActive]}>
              注册
            </Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text style={styles.label}>账户名</Text>
          <TextInput
            autoCapitalize="none"
            autoCorrect={false}
            editable={!loading}
            onChangeText={setUsername}
            placeholder="3-24 位字母、数字或下划线"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
            value={username}
          />

          <Text style={styles.label}>密码</Text>
          <TextInput
            autoCapitalize="none"
            autoCorrect={false}
            editable={!loading}
            onChangeText={setPassword}
            placeholder="8-64 位"
            placeholderTextColor={colors.textMuted}
            secureTextEntry
            style={styles.input}
            value={password}
          />

          {mode === 'register' ? (
            <>
              <Text style={styles.label}>邮箱（可选）</Text>
              <TextInput
                autoCapitalize="none"
                autoCorrect={false}
                editable={!loading}
                keyboardType="email-address"
                onChangeText={setEmail}
                placeholder="用于后续找回密码"
                placeholderTextColor={colors.textMuted}
                style={styles.input}
                value={email}
              />
            </>
          ) : null}

          <Text style={styles.label}>服务器地址</Text>
          <TextInput
            autoCapitalize="none"
            autoCorrect={false}
            editable={!loading}
            onChangeText={setServerUrl}
            placeholder="http://10.0.2.2:8080"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
            value={serverUrl}
          />
          <Text style={styles.hint}>
            模拟器访问宿主机用 10.0.2.2；真机请填写电脑的局域网 IP（同一 Wi-Fi）。生产环境请使用 HTTPS 地址。
          </Text>

          {error ? <Text style={styles.error}>{error}</Text> : null}

          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={() => {
              void handleSubmit();
            }}
            style={({ pressed }) => [
              styles.submitButton,
              loading && styles.submitDisabled,
              pressed && styles.pressed,
            ]}>
            {loading ? (
              <ActivityIndicator color={colors.white} />
            ) : (
              <Text style={styles.submitText}>{mode === 'login' ? '登录' : '注册并登录'}</Text>
            )}
          </Pressable>
        </View>

        <Text style={styles.note}>
          密码只用于向服务器登录，不会保存在本机。本机只保存登录令牌；退出登录会清除令牌并切回游客数据。
        </Text>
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
  heroTitle: {
    ...typography.heading,
    color: colors.text,
  },
  heroText: {
    ...typography.caption,
    color: colors.textSecondary,
    lineHeight: 20,
  },
  modeRow: {
    flexDirection: 'row',
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.md,
    padding: 4,
    gap: 4,
  },
  modeButton: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
  },
  modeButtonActive: {
    backgroundColor: colors.surface,
  },
  modeText: {
    ...typography.bodyStrong,
    color: colors.textSecondary,
  },
  modeTextActive: {
    color: colors.primary,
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
    ...typography.captionStrong,
    color: colors.textSecondary,
    marginTop: spacing.sm,
  },
  input: {
    ...typography.body,
    color: colors.text,
    backgroundColor: colors.background,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginTop: spacing.xs,
  },
  hint: {
    ...typography.label,
    color: colors.textMuted,
    marginTop: spacing.xs,
    lineHeight: 16,
  },
  error: {
    ...typography.caption,
    color: colors.danger,
    marginTop: spacing.sm,
  },
  submitButton: {
    marginTop: spacing.lg,
    backgroundColor: colors.primary,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  submitDisabled: {
    opacity: 0.6,
  },
  submitText: {
    ...typography.bodyStrong,
    color: colors.white,
  },
  note: {
    ...typography.label,
    color: colors.textMuted,
    lineHeight: 18,
  },
  pressed: {
    opacity: 0.85,
  },
});
