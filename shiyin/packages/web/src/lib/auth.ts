import { reactive } from 'vue';
import { ApiError, get, post } from './api';

export type Role = 'admin' | 'recorder' | 'qc';

export interface Me {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  mustChangePassword: boolean;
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

export async function logout() {
  await post('/api/auth/logout').catch(() => {});
  auth.user = null;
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
