<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { get, patch, post } from '../../lib/api';
import { fmtHours } from '../../lib/types';
import { toast } from '../../lib/toast';
import { useAsk } from '../../lib/admin/ask';
import { errMsg, run } from '../../lib/admin/run';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';

interface Org { id: number; name: string; inviteCode: string; active: boolean; createdAt: string; members: number; durationSec: number }

const orgs = ref<Org[]>([]);
const name = ref('');
/** 只放列表加载失败；写操作的结果都用 toast */
const error = ref('');
const copied = ref<number | null>(null);
const creating = ref(false);
/** 正在开放 / 停止报名的组织（防连点） */
const toggling = ref<number | null>(null);
const { ask, busy: askBusy, open: openAsk, confirm: runAsk, cancel: cancelAsk } = useAsk();

async function load() {
  try {
    orgs.value = await get<Org[]>('/api/orgs');
    error.value = '';
  } catch (err) {
    error.value = errMsg(err);
  }
}
onMounted(load);

const link = (o: Org) => `${location.origin}/join/${o.inviteCode}`;

async function create() {
  // 防双击（回车 + 点按钮）重复创建
  if (creating.value || !name.value) return;
  creating.value = true;
  try {
    const n = name.value;
    await run(async () => {
      await post('/api/orgs', { name: n });
      name.value = '';
      await load();
    }, `已新建组织“${n}”`);
  } finally {
    creating.value = false;
  }
}
async function copy(o: Org) {
  const text = link(o);
  try {
    await navigator.clipboard.writeText(text);
    copied.value = o.id;
    setTimeout(() => (copied.value = null), 1500);
  } catch {
    // 非 HTTPS 下剪贴板不可用：选中页面上的链接文字，提示用户自己按 Ctrl+C
    const el = document.getElementById(`org-link-${o.id}`);
    const sel = window.getSelection();
    if (el && sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    toast('浏览器不允许自动复制，已选中链接，请按 Ctrl+C 复制', 'info', 5000);
  }
}
function reset(o: Org) {
  openAsk({
    title: `重置“${o.name}”的邀请链接？`, message: '旧链接立即失效（已注册的人不受影响）。', okText: '重置链接', danger: true,
    run: async () => {
      await post(`/api/orgs/${o.id}/invite/reset`);
      toast('邀请链接已重置，记得把新链接发给兼职');
      await load();
    },
  });
}
async function toggle(o: Org) {
  if (toggling.value !== null) return;
  toggling.value = o.id;
  try {
    await run(async () => {
      await patch(`/api/orgs/${o.id}`, { active: !o.active });
      await load();
    }, o.active ? `“${o.name}”已停止报名` : `“${o.name}”已开放报名`);
  } finally {
    toggling.value = null;
  }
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
        <button class="btn primary sm" :disabled="!name || creating" @click="create">{{ creating ? '创建中…' : '新建组织' }}</button>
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
                <div class="row"><span :id="`org-link-${o.id}`" class="mono small link">{{ link(o) }}</span>
                  <button class="btn sm" :disabled="!o.active" @click="copy(o)"><Icon :name="copied === o.id ? 'check' : 'link'" /> {{ copied === o.id ? '已复制' : '复制' }}</button>
                </div>
              </td>
              <td><span class="tag" :class="o.active ? 'ok' : ''">{{ o.active ? '可报名' : '已停止报名' }}</span></td>
              <td class="row">
                <button class="btn sm" @click="reset(o)">重置链接</button>
                <button class="btn sm" :disabled="toggling === o.id" @click="toggle(o)">{{ o.active ? '停止报名' : '开放报名' }}</button>
              </td>
            </tr>
            <tr v-if="!orgs.length"><td colspan="6" class="empty">还没有组织，先新建一个</td></tr>
          </tbody>
        </table>
      </div>
    </div>
    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk" />
  </div>
</template>

<style scoped>
.link { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; }
</style>
