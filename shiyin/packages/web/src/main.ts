import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import App from './App.vue';
import { auth, homeFor, loadMe, type Role } from './lib/auth';
import { setUnauthorizedHandler } from './lib/api';
import './styles/base.css';

declare module 'vue-router' {
  interface RouteMeta {
    title?: string;
    /** 需要登录；可限定角色 */
    roles?: Role[];
    /** 有审核权限（canReview）的人也放行 */
    reviewer?: boolean;
    public?: boolean;
  }
}

const router = createRouter({
  history: createWebHistory(),
  routes: [
    // 首页：去哪由守卫决定（redirect 在守卫之前执行，那时还没加载登录状态）
    { path: '/', component: { render: () => null }, meta: { public: true } },
    { path: '/login', component: () => import('./pages/Login.vue'), meta: { title: '登录', public: true } },
    { path: '/change-password', component: () => import('./pages/ChangePassword.vue'), meta: { title: '修改密码' } },

    // 兼职（手机）：邀请链接报名 → 任务大厅抢单 → 按任务包录音
    { path: '/join/:code', component: () => import('./pages/w/Join.vue'), meta: { title: '兼职报名', public: true } },
    { path: '/w', component: () => import('./pages/w/Home.vue'), meta: { title: '录音任务', roles: ['recorder'] } },
    { path: '/w/p/:id', component: () => import('./pages/w/Package.vue'), meta: { title: '录音', roles: ['recorder'] } },
    { path: '/w/me', component: () => import('./pages/w/Me.vue'), meta: { title: '我的', roles: ['recorder'] } },

    // 后台（电脑）
    {
      path: '/admin',
      component: () => import('./pages/admin/Layout.vue'),
      // 审核员（含开了审核权限的兼职）也能进后台：审核、正字表、语音明细、数据大屏（子路由 reviewer: true）
      meta: { roles: ['admin', 'qc'], reviewer: true },
      children: [
        { path: '', redirect: () => (auth.user?.role === 'admin' ? '/admin/batches' : '/admin/review') },
        { path: 'batches', component: () => import('./pages/admin/Batches.vue'), meta: { title: '需求批次', roles: ['admin'] } },
        { path: 'batches/:id', component: () => import('./pages/admin/BatchDetail.vue'), meta: { title: '批次详情', roles: ['admin'] } },
        { path: 'regions', component: () => import('./pages/admin/Regions.vue'), meta: { title: '区县与片区', roles: ['admin'] } },
        { path: 'review', component: () => import('./pages/admin/Review.vue'), meta: { title: '任务包审核', roles: ['admin', 'qc'], reviewer: true } },
        { path: 'review/:pid', component: () => import('./pages/admin/ReviewPackage.vue'), meta: { title: '审核任务包', roles: ['admin', 'qc'], reviewer: true } },
        { path: 'orthography', component: () => import('./pages/admin/Orthography.vue'), meta: { title: '正字表', roles: ['admin', 'qc'], reviewer: true } },
        { path: 'recordings', component: () => import('./pages/admin/Recordings.vue'), meta: { title: '语音明细', roles: ['admin', 'qc'], reviewer: true } },
        { path: 'exports', component: () => import('./pages/admin/Exports.vue'), meta: { title: '导出记录', roles: ['admin'] } },
        { path: 'stats', component: () => import('./pages/admin/Stats.vue'), meta: { title: '数据大屏', roles: ['admin', 'qc'], reviewer: true } },
        { path: 'workers', component: () => import('./pages/admin/Workers.vue'), meta: { title: '兼职人员', roles: ['admin'] } },
        { path: 'orgs', component: () => import('./pages/admin/Orgs.vue'), meta: { title: '组织与邀请', roles: ['admin'] } },
        { path: 'users', component: () => import('./pages/admin/Users.vue'), meta: { title: '后台账号', roles: ['admin'] } },
      ],
    },

    // M0 真机验证（访问口令）
    { path: '/lab', component: () => import('./pages/RecordLab.vue'), meta: { title: '录音实测', public: true } },
    { path: '/lab/results', component: () => import('./pages/Results.vue'), meta: { title: '实测结果', public: true } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

router.beforeEach(async (to) => {
  if (!auth.loaded) await loadMe().catch(() => {});
  if (to.path === '/') return homeFor(auth.user);
  // 已登录的人打开登录页：直接回各自的首页
  if (to.path === '/login' && auth.user && !to.query.next) return homeFor(auth.user);
  if (to.meta.public) return true;
  const u = auth.user;
  if (!u) return { path: '/login', query: to.fullPath !== '/' ? { next: to.fullPath } : {} };
  if (u.mustChangePassword && to.path !== '/change-password') return '/change-password';
  // 每一级路由都要放行：角色在列表里，或该路由允许审核员（reviewer）且本人有审核权限
  const ok = to.matched.every((r) => !r.meta.roles || r.meta.roles.includes(u.role) || (r.meta.reviewer && u.canReview));
  if (!ok) return homeFor(u);
  return true;
});

router.afterEach((to) => {
  document.title = `${to.meta.title ?? ''} · 春科-拾音`;
});

/**
 * 发布新版本后，没刷新的旧页面再点进还没打开过的页面，会去加载旧文件名的分块而失败（白屏、点不动）。
 * 这时直接整页打开目标地址，拿到新版本。10 秒内只自动刷新一次，免得服务器真出问题时反复刷新。
 * 录音队列存在本地，刷新不会丢已提交的录音。
 */
const CHUNK_RELOAD_KEY = 'shiyin-chunk-reload-at';
const isChunkError = (err: unknown) =>
  /dynamically imported module|Importing a module script failed|error loading dynamically imported|Unable to preload CSS|Failed to fetch/i.test(
    String((err as Error)?.message ?? err),
  );
router.onError((err, to) => {
  if (!isChunkError(err)) return;
  const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0);
  if (Date.now() - last < 10_000) return;
  sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  window.location.assign(to.fullPath);
});

setUnauthorizedHandler(() => {
  auth.user = null;
  if (router.currentRoute.value.path !== '/login') void router.push({ path: '/login', query: { next: router.currentRoute.value.fullPath } });
});

createApp(App).use(router).mount('#app');
