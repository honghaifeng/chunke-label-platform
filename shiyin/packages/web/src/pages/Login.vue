<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { homeFor, login } from '../lib/auth';

const router = useRouter();
const route = useRoute();
const username = ref(localStorage.getItem('shiyin.lastUser') ?? '');
const password = ref('');
const error = ref('');
const busy = ref(false);

async function submit() {
  error.value = '';
  busy.value = true;
  try {
    const u = await login(username.value.trim(), password.value);
    localStorage.setItem('shiyin.lastUser', username.value.trim());
    const next = typeof route.query.next === 'string' && route.query.next.startsWith('/') ? route.query.next : '';
    await router.replace(u.mustChangePassword ? '/change-password' : next || homeFor(u));
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="page login">
    <div class="logo">拾音<small>春科 · 方言语音采集</small></div>
    <form class="card" @submit.prevent="submit">
      <label class="field">用户名<input v-model="username" autocomplete="username" autocapitalize="off" required /></label>
      <label class="field">密码<input v-model="password" type="password" autocomplete="current-password" required /></label>
      <p v-if="error" class="error">{{ error }}</p>
      <button class="btn primary block" :disabled="busy">{{ busy ? '登录中…' : '登录' }}</button>
    </form>
    <p class="muted small center">忘记密码请联系管理员重置。</p>
  </div>
</template>

<style scoped>
.login { padding-top: 12vh; max-width: 380px; }
.logo { font-size: 32px; font-weight: 800; text-align: center; margin-bottom: 20px; color: var(--accent); }
.logo small { display: block; font-size: 14px; font-weight: 500; color: var(--muted); margin-top: 4px; }
.center { text-align: center; }
</style>
