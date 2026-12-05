<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { get, patch, post } from '../../lib/api';
import { auth } from '../../lib/auth';

interface UserRow { id: number; username: string; displayName: string; role: 'admin' | 'recorder' | 'qc'; active: boolean; mustChangePassword: boolean; createdAt: string }
const ROLE_LABEL = { admin: '管理员', qc: '质检（只读）', recorder: '兼职' } as const;

const users = ref<UserRow[]>([]);
const error = ref('');
const secret = ref<{ username: string; password: string } | null>(null);
const form = reactive({ username: '', displayName: '', role: 'admin' as 'admin' | 'qc' });
/** 兼职在“兼职人员”里管理，这里只放后台账号 */
const staff = computed(() => users.value.filter((u) => u.role !== 'recorder'));

async function load() {
  try {
    users.value = await get<UserRow[]>('/api/users');
  } catch (err) {
    error.value = (err as Error).message;
  }
}
onMounted(load);

async function create() {
  error.value = '';
  try {
    const r = await post<{ tempPassword: string }>('/api/users', form);
    secret.value = { username: form.username, password: r.tempPassword };
    Object.assign(form, { username: '', displayName: '' });
    await load();
  } catch (err) {
    error.value = (err as Error).message;
  }
}
async function resetPw(u: UserRow) {
  if (!confirm(`重置 ${u.displayName} 的密码？`)) return;
  const r = await post<{ tempPassword: string }>(`/api/users/${u.id}/reset-password`);
  secret.value = { username: u.username, password: r.tempPassword };
  await load();
}
async function toggle(u: UserRow) {
  if (u.active && !confirm(`停用 ${u.displayName}？`)) return;
  try {
    await patch(`/api/users/${u.id}`, { active: !u.active });
    await load();
  } catch (err) {
    error.value = (err as Error).message;
  }
}
</script>

<template>
  <div>
    <div class="page-head"><div><h1>后台账号</h1><div class="sub">管理员和只读查看的账号。兼职通过邀请链接自己报名，在“兼职人员”里管理</div></div></div>
    <div v-if="secret" class="banner ok row between">
      <span><b>{{ secret.username }}</b> 的初始密码：<code class="mono">{{ secret.password }}</code>（只显示这一次，首次登录须修改）</span>
      <button class="btn sm" @click="secret = null">知道了</button>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>
    <div class="panel">
      <form class="toolbar" @submit.prevent="create">
        <input v-model.trim="form.username" class="input" placeholder="用户名（字母或数字）" required />
        <input v-model.trim="form.displayName" class="input" placeholder="姓名" required />
        <select v-model="form.role" class="input"><option value="admin">管理员</option><option value="qc">质检（只读）</option></select>
        <button class="btn primary sm">新建账号</button>
      </form>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>用户名</th><th>姓名</th><th>角色</th><th>状态</th><th></th></tr></thead>
          <tbody>
            <tr v-for="u in staff" :key="u.id">
              <td class="mono">{{ u.username }}</td>
              <td>{{ u.displayName }}</td>
              <td>{{ ROLE_LABEL[u.role] }}</td>
              <td><span class="tag" :class="u.active ? 'ok' : 'bad'">{{ u.active ? '正常' : '已停用' }}</span><span v-if="u.mustChangePassword" class="tag warn" style="margin-left: 4px">未改初始密码</span></td>
              <td class="row">
                <button class="btn sm" @click="resetPw(u)">重置密码</button>
                <button v-if="u.id !== auth.user?.id" class="btn sm" :class="u.active ? 'danger' : ''" @click="toggle(u)">{{ u.active ? '停用' : '启用' }}</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
