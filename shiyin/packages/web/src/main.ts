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
      meta: { roles: ['admin', 'qc'] },
      children: [
        { path: '', redirect: () => (auth.user?.role === 'qc' ? '/admin/recordings' : '/admin/batches') },
        { path: 'batches', component: () => import('./pages/admin/Batches.vue'), meta: { title: '需求批次', roles: ['admin'] } },
        { path: 'batches/:id', component: () => import('./pages/admin/BatchDetail.vue'), meta: { title: '批次详情', roles: ['admin'] } },
        { path: 'regions', component: () => import('./pages/admin/Regions.vue'), meta: { title: '区县与片区', roles: ['admin'] } },
        { path: 'review', component: () => import('./pages/admin/Review.vue'), meta: { title: '任务包审核', roles: ['admin'] } },
        { path: 'recordings', component: () => import('./pages/admin/Recordings.vue'), meta: { title: '语音明细', roles: ['admin', 'qc'] } },
        { path: 'exports', component: () => import('./pages/admin/Exports.vue'), meta: { title: '导出记录', roles: ['admin'] } },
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
  if (to.meta.roles && !to.meta.roles.includes(u.role)) return homeFor(u);
  return true;
});

router.afterEach((to) => {
  document.title = `${to.meta.title ?? ''} · 春科-拾音`;
});

setUnauthorizedHandler(() => {
  auth.user = null;
  if (router.currentRoute.value.path !== '/login') void router.push({ path: '/login', query: { next: router.currentRoute.value.fullPath } });
});

createApp(App).use(router).mount('#app');
