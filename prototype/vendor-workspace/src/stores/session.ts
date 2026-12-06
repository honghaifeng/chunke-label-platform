import { defineStore } from 'pinia'
import { http } from '@/api/client'

export interface SessionUser {
  name: string
  account: string
  role: string
  /** 后端 platform_role 原值，用于按角色显示入口 */
  platformRole?: string
}

interface SessionState {
  loggedIn: boolean
  user: SessionUser
  orgCode: string
}

const KEY = 'dingtag-vendor-demo-session'

function load(): SessionState {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) return JSON.parse(raw) as SessionState
  } catch {
    /* ignore */
  }
  return {
    loggedIn: false,
    user: { name: '陈可', account: 'chunke_001', role: '组织管理员' },
    orgCode: ''
  }
}

export const useSession = defineStore('session', {
  state: (): SessionState => load(),
  actions: {
    persist() {
      localStorage.setItem(KEY, JSON.stringify({ loggedIn: this.loggedIn, user: this.user, orgCode: this.orgCode }))
    },
    /** 真实登录：复用后端会话 Cookie。 */
    async login(account: string, password = '') {
      const resp = await http.post<{ ok: boolean; user: any }>('/api/login', {
        username: account,
        password
      })
      this.loggedIn = true
      this.user = {
        name: resp.user.name,
        account: resp.user.username,
        role: resp.user.role_label || resp.user.platform_role,
        platformRole: resp.user.platform_role
      }
      this.persist()
    },
    /** 用已有 Cookie 恢复登录态；失败时清空本地状态。 */
    async hydrate() {
      try {
        const me = await http.get<{ user: any; role_label: string }>('/api/me')
        this.loggedIn = true
        this.user = {
          name: me.user.name,
          account: me.user.username,
          role: me.role_label || me.user.platform_role,
          platformRole: me.user.platform_role
        }
        this.persist()
        return true
      } catch {
        this.loggedIn = false
        this.persist()
        return false
      }
    },
    selectOrg(code: string) {
      this.orgCode = code
      this.persist()
    },
    logout() {
      http.post('/api/logout').catch(() => undefined)
      this.loggedIn = false
      this.orgCode = ''
      this.persist()
    }
  }
})
