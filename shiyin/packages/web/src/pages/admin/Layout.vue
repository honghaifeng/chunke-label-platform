<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { get } from '../../lib/api';
import { auth, logout } from '../../lib/auth';
import Icon, { PATHS } from '../../components/Icon.vue';

const router = useRouter();
const route = useRoute();
/** 待审核的任务包数，显示在菜单上；切换页面时刷新 */
const pending = ref(0);
async function loadPending() {
  if (!auth.user?.canReview) return;
  pending.value = (await get<{ total: number }>('/api/review/packages?status=submitted').catch(() => ({ total: 0 }))).total;
}
onMounted(() => {
  loadPending();
  window.addEventListener('sy:review-changed', loadPending);
});
onBeforeUnmount(() => window.removeEventListener('sy:review-changed', loadPending));
/** 标注平台地址（账号两边通用），管理员菜单底部给个入口 */
const labelUrl = ref('');
onMounted(async () => {
  labelUrl.value = (await get<{ labelUrl: string }>('/api/meta').catch(() => ({ labelUrl: '' }))).labelUrl;
});
watch(() => route.fullPath, loadPending);
async function out() {
  if (!(await logout())) return;
  await router.replace('/login');
}

/** who：admin 只有管理员看得到；qc 管理员和审核员（qc）；review 所有有审核权限的人（含开了审核权限的兼职） */
type Who = 'admin' | 'qc' | 'review';
const groups: Array<{ title: string; items: Array<{ to: string; label: string; icon: keyof typeof PATHS; who: Who }> }> = [
  { title: '采集任务', items: [
    { to: '/admin/stats', label: '数据大屏', icon: 'chart', who: 'admin' },
    { to: '/admin/batches', label: '需求批次', icon: 'batch', who: 'admin' },
    { to: '/admin/regions', label: '区县与片区', icon: 'map', who: 'admin' },
    { to: '/admin/review', label: '任务包审核', icon: 'check', who: 'review' },
    { to: '/admin/orthography', label: '正字表', icon: 'book', who: 'review' },
    { to: '/admin/recordings', label: '语音明细', icon: 'mic', who: 'qc' },
    { to: '/admin/exports', label: '导出记录', icon: 'download', who: 'admin' },
  ] },
  { title: '兼职与组织', items: [
    { to: '/admin/workers', label: '兼职人员', icon: 'users', who: 'admin' },
    { to: '/admin/orgs', label: '组织与邀请', icon: 'org', who: 'admin' },
  ] },
  { title: '系统', items: [
    { to: '/admin/users', label: '后台账号', icon: 'key', who: 'admin' },
  ] },
];
function canSee(who: Who): boolean {
  const u = auth.user;
  if (!u) return false;
  if (u.role === 'admin') return true;
  if (who === 'qc') return u.role === 'qc';
  if (who === 'review') return !!u.canReview;
  return false;
}
const roleLabel = () => (auth.user?.role === 'admin' ? '管理员' : auth.user?.role === 'qc' ? '审核员' : '兼职审核员');
</script>

<template>
  <div class="shell">
    <aside class="side">
      <div class="logo">
        <div class="mark">拾</div>
        <div><b>拾音</b><small>方言采集任务后台</small></div>
      </div>
      <nav>
        <template v-for="g in groups" :key="g.title">
          <template v-if="g.items.some((i) => canSee(i.who))">
          <div class="group">{{ g.title }}</div>
          <RouterLink v-for="it in g.items.filter((i) => canSee(i.who))" :key="it.to" :to="it.to" class="item">
            <Icon :name="it.icon" /> <span class="grow">{{ it.label }}</span>
            <span v-if="it.to === '/admin/review' && pending" class="count">{{ pending }}</span>
          </RouterLink>
          </template>
        </template>
        <template v-if="auth.user?.role === 'admin' && labelUrl">
          <div class="group">标注平台</div>
          <a class="item" :href="labelUrl" target="_blank" rel="noopener" title="审核通过的录音在这里标注，账号与拾音通用">
            <Icon name="check" /> <span class="grow">去标注平台</span>
          </a>
        </template>
      </nav>
      <div class="me">
        <div class="avatar">{{ auth.user?.displayName?.slice(0, 1) }}</div>
        <div class="grow"><b>{{ auth.user?.displayName }}</b><small>{{ roleLabel() }}</small></div>
        <RouterLink class="icon-btn" to="/change-password" title="修改密码"><Icon name="key" /></RouterLink>
        <button class="icon-btn" title="退出" @click="out"><Icon name="logout" /></button>
      </div>
    </aside>
    <main class="main"><RouterView /></main>
  </div>
</template>

<style scoped>
.shell { display: flex; min-height: 100vh; }
.side { width: 216px; flex: none; background: #fff; border-right: 1px solid var(--line); display: flex; flex-direction: column; position: sticky; top: 0; height: 100vh; }
.logo { display: flex; align-items: center; gap: 10px; padding: 16px; border-bottom: 1px solid var(--line); }
.logo .mark { width: 32px; height: 32px; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 700; display: flex; align-items: center; justify-content: center; }
.logo b { display: block; font-size: 15px; }
.logo small, .me small { display: block; font-size: 12px; color: var(--muted); }
nav { flex: 1; overflow-y: auto; padding: 8px 8px 16px; }
.group { font-size: 12px; color: var(--muted); padding: 14px 10px 6px; }
.item { display: flex; align-items: center; gap: 10px; height: 36px; padding: 0 10px; border-radius: 6px; color: var(--ink-2); text-decoration: none; font-size: 14px; position: relative; }
.item:hover { background: #f3f4f6; }
.item.router-link-active { background: var(--accent-weak); color: var(--accent); font-weight: 600; }
.item.router-link-active::before { content: ''; position: absolute; left: -8px; top: 8px; bottom: 8px; width: 3px; border-radius: 2px; background: var(--accent); }
.count { min-width: 18px; padding: 0 6px; border-radius: 9px; background: var(--amber); color: #fff; font-size: 12px; line-height: 18px; text-align: center; font-weight: 600; }
.me { display: flex; align-items: center; gap: 8px; padding: 12px; border-top: 1px solid var(--line); }
.me b { font-size: 13px; }
.avatar { width: 30px; height: 30px; border-radius: 50%; background: var(--ink-2); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 13px; }
.icon-btn { border: 0; background: none; color: var(--muted); padding: 4px; border-radius: 4px; display: inline-flex; cursor: pointer; }
.icon-btn:hover { background: #f3f4f6; color: var(--ink); }
.main { flex: 1; min-width: 0; padding: 20px 24px 48px; }

/* 窄屏（手机、竖屏平板）：侧栏变成顶部横向菜单，可以左右滑 */
@media (max-width: 860px) {
  .shell { flex-direction: column; }
  .side { width: auto; height: auto; position: sticky; top: 0; z-index: 40; border-right: 0; border-bottom: 1px solid var(--line); flex-direction: row; flex-wrap: wrap; align-items: center; }
  .logo { border-bottom: 0; padding: 10px 12px; }
  .logo small { display: none; }
  .me { border-top: 0; margin-left: auto; padding: 8px 12px; }
  .me .grow, .avatar { display: none; }
  nav { order: 3; flex: 1 0 100%; box-sizing: border-box; min-width: 0; display: flex; gap: 4px; overflow-x: auto; padding: 0 8px 8px; scrollbar-width: none; }
  nav::-webkit-scrollbar { display: none; }
  .group { display: none; }
  .item { flex: none; height: 32px; font-size: 13px; gap: 6px; }
  .item .grow { flex: none; }
  .item.router-link-active::before { display: none; }
  .main { padding: 14px 12px 40px; }
}
</style>
