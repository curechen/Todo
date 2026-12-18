import { useEffect } from 'react';
import { AppState } from 'react-native';

import { useAccountStore } from '@/stores/account';
import { useDataVersion } from '@/stores/data-version';

import { refreshSyncState, syncNow } from './engine';

/**
 * 登录后的同步触发器：启动 / 切回账户、本地数据变化（防抖 800ms）、回到前台时触发同步。
 * 游客状态下不注册任何监听。
 */
export function SyncBootstrap() {
  const userId = useAccountStore((state) => state.userId);

  useEffect(() => {
    if (!userId) return;

    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleSync = (delay: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void syncNow();
      }, delay);
    };

    const unsubscribe = useDataVersion.subscribe(() => {
      void refreshSyncState();
      scheduleSync(800);
    });

    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') scheduleSync(300);
    });

    void refreshSyncState();
    scheduleSync(200);

    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
      appStateSubscription.remove();
    };
  }, [userId]);

  return null;
}
