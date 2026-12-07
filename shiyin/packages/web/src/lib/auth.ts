import { reactive } from 'vue';
import { ApiError, get, post } from './api';
// 和 recordingQueue 互相引用，只在函数里使用，模块初始化时不会碰到未初始化的绑定
import { pendingCountFor } from './recordingQueue';

export type Role = 'admin' | 'recorder' | 'qc';

export interface Me {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  mustChangePassword: boolean;
  /** 能审核任务包（管理员、审核员，或开了审核权限的兼职） */
  canReview?: boolean;
}

export const auth = reactive<{ user: Me | null; loaded: boolean }>({ user: null, loaded: false });

export async function loadMe(): Promise<Me | null> {
  try {
    auth.user = (await get<{ user: Me }>('/api/auth/me')).user;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) throw err;
    auth.user = null;
  }
  auth.loaded = true;
  return auth.user;
}

export async function login(username: string, password: string): Promise<Me> {
  auth.user = (await post<{ user: Me }>('/api/auth/login', { username, password })).user;
  return auth.user;
}

/**
 * 退出登录。当前账号在本机还有没传上去的录音时先确认（退出后这些录音留在手机里，要用原账号登录才能传）。
 * 返回 false 表示用户取消了退出；force=true 跳过确认。
 */
export async function logout(opts: { force?: boolean } = {}): Promise<boolean> {
  const uid = auth.user?.id;
  if (!opts.force && uid != null) {
    const n = await pendingCountFor(uid).catch(() => 0);
    if (n && !confirm(`你还有 ${n} 条录音没上传完。\n\n退出后这些录音会留在这部手机里，要用这个账号重新登录才能继续上传。\n\n确定退出吗？`)) return false;
  }
  await post('/api/auth/logout').catch(() => {});
  auth.user = null;
  return true;
}

export async function changePassword(oldPassword: string, newPassword: string) {
  await post('/api/auth/change-password', { oldPassword, newPassword });
  if (auth.user) auth.user.mustChangePassword = false;
}

/** 登录后去哪：录音员去手机采集页，其他人去管理端 */
export function homeFor(u: Me | null): string {
  if (!u) return '/login';
  if (u.mustChangePassword) return '/change-password';
  return u.role === 'recorder' ? '/w' : '/admin';
}
