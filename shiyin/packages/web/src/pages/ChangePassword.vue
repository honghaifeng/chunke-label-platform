<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { auth, changePassword, homeFor, logout } from '../lib/auth';

const router = useRouter();
const oldPw = ref('');
const newPw = ref('');
const newPw2 = ref('');
const error = ref('');
const busy = ref(false);

async function submit() {
  error.value = '';
  if (newPw.value !== newPw2.value) {
    error.value = '两次输入的新密码不一致';
    return;
  }
  busy.value = true;
  try {
    await changePassword(oldPw.value, newPw.value);
    await router.replace(homeFor(auth.user));
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}

async function out() {
  if (!(await logout())) return;
  await router.replace('/login');
}
</script>

<template>
  <div class="page" style="padding-top: 8vh; max-width: 380px">
    <div class="top">
      <div class="brand">修改密码</div>
      <button class="btn sm" @click="out">退出</button>
    </div>
    <p v-if="auth.user?.mustChangePassword" class="banner warn">首次登录请先把初始密码改成你自己的密码。</p>
    <form class="card" @submit.prevent="submit">
      <label class="field">当前密码<input v-model="oldPw" type="password" autocomplete="current-password" required /></label>
      <label class="field">新密码<input v-model="newPw" type="password" placeholder="至少 8 位，含字母和数字" autocomplete="new-password" required /></label>
      <label class="field">再输一次新密码<input v-model="newPw2" type="password" autocomplete="new-password" required /></label>
      <p v-if="error" class="error">{{ error }}</p>
      <button class="btn primary block" :disabled="busy">{{ busy ? '保存中…' : '保存' }}</button>
    </form>
  </div>
</template>
