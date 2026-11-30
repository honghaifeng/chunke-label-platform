import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import { useSession } from './stores/session'
import './styles/base.css'
import './styles/stats.css'

const pinia = createPinia()
const app = createApp(App).use(pinia).use(router)
const session = useSession(pinia)

// 用后端会话 Cookie 恢复登录态后再挂载，避免刷新页面被守卫误判为未登录。
session.hydrate().finally(() => app.mount('#app'))

// 后端 401：清理本地登录态并回到登录页
window.addEventListener('api-unauthorized', () => {
  session.loggedIn = false
  session.persist()
  if (router.currentRoute.value.path !== '/login') router.push('/login')
})
