<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { get, patch, post } from '../../lib/api';
import { auth } from '../../lib/auth';
import { toast } from '../../lib/toast';
import { useAsk } from '../../lib/admin/ask';
import { errMsg, run } from '../../lib/admin/run';
import ConfirmDialog from '../../components/ConfirmDialog.vue';

interface UserRow { id: number; username: string; displayName: string; role: 'admin' | 'recorder' | 'qc'; active: boolean; mustChangePassword: boolean; createdAt: string; canReview: boolean }
const ROLE_LABEL = { admin: '管理员', qc: '审核员', recorder: '兼职' } as const;
/** 角色说明：新建账号时显示在下拉框旁边 */
const ROLE_DESC = { admin: '所有功能', qc: '审核任务包、维护正字表、看语音明细和数据大屏', recorder: '' } as const;

const users = ref<UserRow[]>([]);
/** 只放列表加载失败；写操作的结果都用 toast */
const error = ref('');
const creating = ref(false);
const { ask, busy: askBusy, open: openAsk, confirm: runAsk, cancel: cancelAsk } = useAsk();
const secret = ref<{ username: string; password: string } | null>(null);
const form = reactive({ username: '', displayName: '', role: 'admin' as 'admin' | 'qc' });
/** 后台账号 + 设为审核员的兼职（兼职本身在“兼职人员”里管理） */
const staff = computed(() => users.value.filter((u) => u.role !== 'recorder' || u.canReview));
/** 兼职出身的审核员：移除身份后变回普通兼职 */
function unReview(u: UserRow) {
  openAsk({
    title: `取消 ${u.displayName} 的审核员身份？`, message: '变回普通兼职：不能再审核、看语音明细和数据大屏；录音和结算不受影响。', okText: '取消审核员', danger: true,
    run: async () => {
      await patch(`/api/workers/${u.id}/review`, { canReview: false });
      toast(`${u.displayName} 已变回普通兼职`);
      await load();
    },
  });
}

async function load() {
  try {
    users.value = await get<UserRow[]>('/api/users');
    error.value = '';
  } catch (err) {
    error.value = errMsg(err);
  }
}
onMounted(load);

async function create() {
  // 防双击重复提交
  if (creating.value) return;
  creating.value = true;
  try {
    await run(async () => {
      const r = await post<{ tempPassword: string }>('/api/users', form);
      secret.value = { username: form.username, password: r.tempPassword };
      Object.assign(form, { username: '', displayName: '' });
      await load();
    });
  } finally {
    creating.value = false;
  }
}
/** 重置别人的密码（自己那一行不显示这个按钮：后端会销毁本人会话，自己改密码走“修改密码”） */
function resetPw(u: UserRow) {
  openAsk({
    title: `重置 ${u.displayName} 的密码？`, message: '旧密码立即失效，新密码只显示一次。', okText: '重置密码', danger: true,
    run: async () => {
      const r = await post<{ tempPassword: string }>(`/api/users/${u.id}/reset-password`);
      secret.value = { username: u.username, password: r.tempPassword };
      await load();
    },
  });
}
function toggle(u: UserRow) {
  const go = async () => {
    await patch(`/api/users/${u.id}`, { active: !u.active });
    toast(u.active ? `已停用 ${u.displayName}` : `已启用 ${u.displayName}`);
    await load();
  };
  if (!u.active) return void run(go);
  openAsk({ title: `停用 ${u.displayName}？`, message: '停用后无法登录后台。', okText: '停用', danger: true, run: go });
}
</script>

<template>
  <div>
    <div class="page-head"><div><h1>后台账号</h1><div class="sub">管理员和审核员。审核员能审核任务包、维护正字表、看语音明细和数据大屏；兼职也可以设为审核员（在“兼职人员”里打开“审核员”开关），会一起列在这里</div></div></div>
    <div v-if="secret" class="banner ok row between">
      <span><b>{{ secret.username }}</b> 的初始密码：<code class="mono">{{ secret.password }}</code>（只显示这一次，首次登录须修改）</span>
      <button class="btn sm" @click="secret = null">知道了</button>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>
    <div class="panel">
      <form class="toolbar" @submit.prevent="create">
        <input v-model.trim="form.username" class="input" placeholder="用户名（字母或数字）" required />
        <input v-model.trim="form.displayName" class="input" placeholder="姓名" required />
        <select v-model="form.role" class="input"><option value="admin">管理员</option><option value="qc">审核员</option></select>
        <span class="small muted">{{ ROLE_DESC[form.role] }}</span>
        <button class="btn primary sm" :disabled="creating">{{ creating ? '创建中…' : '新建账号' }}</button>
      </form>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>用户名</th><th>姓名</th><th>角色</th><th>状态</th><th></th></tr></thead>
          <tbody>
            <tr v-for="u in staff" :key="u.id">
              <td class="mono">{{ u.username }}</td>
              <td>{{ u.displayName }}</td>
              <td v-if="u.role === 'recorder'">审核员 <span class="tag">兼职</span><div class="small muted">用手机号登录；在“兼职人员”里管理</div></td>
              <td v-else>{{ ROLE_LABEL[u.role] }}<div v-if="u.role === 'qc'" class="small muted">{{ ROLE_DESC.qc }}</div></td>
              <td><span class="tag" :class="u.active ? 'ok' : 'bad'">{{ u.active ? '正常' : '已停用' }}</span><span v-if="u.mustChangePassword" class="tag warn" style="margin-left: 4px">未改初始密码</span></td>
              <td v-if="u.role === 'recorder'" class="row">
                <RouterLink class="btn sm" :to="`/admin/workers?q=${encodeURIComponent(u.displayName)}`">兼职详情</RouterLink>
                <button class="btn sm danger" @click="unReview(u)">取消审核员</button>
              </td>
              <td v-else class="row">
                <button v-if="u.id !== auth.user?.id" class="btn sm" @click="resetPw(u)">重置密码</button>
                <button v-if="u.id !== auth.user?.id" class="btn sm" :class="u.active ? 'danger' : ''" @click="toggle(u)">{{ u.active ? '停用' : '启用' }}</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk" />
  </div>
</template>
