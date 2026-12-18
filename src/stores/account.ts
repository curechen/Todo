import { create } from 'zustand';

interface AccountState {
  userId: string | null;
  username: string | null;
  setAccount: (account: { userId: string; username: string } | null) => void;
}

/** 当前登录账户的 UI 状态；token 在 sync/auth.ts 里，不放进 store。 */
export const useAccountStore = create<AccountState>((set) => ({
  userId: null,
  username: null,

  setAccount: (account) =>
    set({
      userId: account?.userId ?? null,
      username: account?.username ?? null,
    }),
}));
