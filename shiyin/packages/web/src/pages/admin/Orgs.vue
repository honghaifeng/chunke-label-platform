<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { get, patch, post } from '../../lib/api';
import { fmtHours } from '../../lib/types';
import Icon from '../../components/Icon.vue';

interface Org { id: number; name: string; inviteCode: string; active: boolean; createdAt: string; members: number; durationSec: number }

const orgs = ref<Org[]>([]);
const name = ref('');
const error = ref('');
const copied = ref<number | null>(null);

async function load() {
  try {
    orgs.value = await get<Org[]>('/api/orgs');
  } catch (err) {
    error.value = (err as Error).message;
  }
}
onMounted(load);

const link = (o: Org) => `${location.origin}/join/${o.inviteCode}`;

async function create() {
  error.value = '';
  try {
    await post('/api/orgs', { name: name.value });
    name.value = '';
    await load();
  } catch (err) {
    error.value = (err as Error).message;
  }
}
async function copy(o: Org) {
  const text = link(o);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // 非 HTTPS 下剪贴板不可用：退回到选中文本
    prompt('复制下面的邀请链接：', text);
  }
  copied.value = o.id;
  setTimeout(() => (copied.value = null), 1500);
}
async function reset(o: Org) {
  if (!confirm(`重置“${o.name}”的邀请链接？旧链接立即失效（已注册的人不受影响）。`)) return;
  await post(`/api/orgs/${o.id}/invite/reset`);
  await load();
}
async function toggle(o: Org) {
  await patch(`/api/orgs/${o.id}`, { active: !o.active });
  await load();
}
</script>

<template>
  <div>
    <div class="page-head">
      <div><h1>组织与邀请</h1><div class="sub">按团队或渠道建组织，把邀请链接发给兼职；兼职打开链接报名后自动归入该组织</div></div>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>

    <div class="panel">
      <div class="toolbar">
        <input v-model.trim="name" class="input" placeholder="新组织名称，如：十堰兼职一组" style="width: 280px" @keyup.enter="create" />
        <button class="btn primary sm" :disabled="!name" @click="create">新建组织</button>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>组织</th><th>成员</th><th>累计录音时长</th><th>邀请链接</th><th>状态</th><th></th></tr></thead>
          <tbody>
            <tr v-for="o in orgs" :key="o.id">
              <td><b>{{ o.name }}</b><div class="small muted">{{ new Date(o.createdAt).toLocaleDateString('zh-CN') }} 创建</div></td>
              <td><RouterLink :to="`/admin/workers`">{{ o.members }} 人</RouterLink></td>
              <td>{{ fmtHours(o.durationSec) }}</td>
              <td>
                <div class="row"><span class="mono small link">{{ link(o) }}</span>
                  <button class="btn sm" :disabled="!o.active" @click="copy(o)"><Icon :name="copied === o.id ? 'check' : 'link'" /> {{ copied === o.id ? '已复制' : '复制' }}</button>
                </div>
              </td>
              <td><span class="tag" :class="o.active ? 'ok' : ''">{{ o.active ? '可报名' : '已停止报名' }}</span></td>
              <td class="row">
                <button class="btn sm" @click="reset(o)">重置链接</button>
                <button class="btn sm" @click="toggle(o)">{{ o.active ? '停止报名' : '开放报名' }}</button>
              </td>
            </tr>
            <tr v-if="!orgs.length"><td colspan="6" class="empty">还没有组织，先新建一个</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.link { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; }
</style>
