<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { get, patch, post } from '../../lib/api';
import { fmtDateTime, fmtHours } from '../../lib/types';
import { toast } from '../../lib/toast';
import { useAsk } from '../../lib/admin/ask';
import { errMsg, run } from '../../lib/admin/run';
import { inviteQr } from '../../lib/admin/qr';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';

interface Org {
  id: number; name: string; inviteCode: string; active: boolean; createdAt: string;
  leaderName: string | null; leaderPhone: string | null; note: string | null;
  members: number; disabled: number; settledSec: number; reviewSec: number; active7d: number;
  joinedToday: number; joined7d: number; lastJoinAt: string | null;
}

const orgs = ref<Org[]>([]);
/** 只放列表加载失败；写操作的结果都用 toast */
const error = ref('');
const copied = ref<number | null>(null);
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
const totals = computed(() => ({
  members: orgs.value.reduce((a, o) => a + o.members, 0),
  today: orgs.value.reduce((a, o) => a + o.joinedToday, 0),
  week: orgs.value.reduce((a, o) => a + o.joined7d, 0),
  active7d: orgs.value.reduce((a, o) => a + o.active7d, 0),
}));

/** 新建 / 编辑：名称、负责人、电话、备注 */
const edit = ref<{ id: number | null; name: string; leaderName: string; leaderPhone: string; note: string; busy: boolean; error: string } | null>(null);
function openEdit(o?: Org) {
  edit.value = o
    ? { id: o.id, name: o.name, leaderName: o.leaderName ?? '', leaderPhone: o.leaderPhone ?? '', note: o.note ?? '', busy: false, error: '' }
    : { id: null, name: '', leaderName: '', leaderPhone: '', note: '', busy: false, error: '' };
}
async function saveEdit() {
  const e = edit.value;
  if (!e || e.busy) return;
  if (!e.name.trim()) {
    e.error = '请填写组织名称';
    return;
  }
  e.busy = true;
  e.error = '';
  const body = { name: e.name.trim(), leaderName: e.leaderName, leaderPhone: e.leaderPhone, note: e.note };
  try {
    if (e.id) await patch(`/api/orgs/${e.id}`, body);
    else await post('/api/orgs', body);
    toast(e.id ? `已保存“${body.name}”` : `已新建组织“${body.name}”，可以复制邀请链接或二维码发给兼职了`);
    edit.value = null;
    await load();
  } catch (err) {
    e.error = errMsg(err);
  } finally {
    e.busy = false;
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

/** 二维码：能直接右键 / 长按保存，也能下载 */
const qr = ref<{ org: Org; img: string } | null>(null);
function showQr(o: Org) {
  qr.value = { org: o, img: inviteQr(link(o), o.name) };
}
function downloadQr() {
  if (!qr.value) return;
  const a = document.createElement('a');
  a.href = qr.value.img;
  a.download = `报名二维码_${qr.value.org.name}.png`;
  a.click();
}

function reset(o: Org) {
  openAsk({
    title: `重置“${o.name}”的邀请链接？`, message: '旧链接和旧二维码立即失效（已注册的人不受影响），记得把新的发给兼职。', okText: '重置链接', danger: true,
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
    }, o.active ? `“${o.name}”已停止报名，打开链接会提示“暂停报名”` : `“${o.name}”已开放报名`);
  } finally {
    toggling.value = null;
  }
}

/** 删除：有成员要选去向（另一个组织 / 未分组） */
const del = ref<{ org: Org; moveTo: string; busy: boolean; error: string } | null>(null);
function openDelete(o: Org) {
  del.value = { org: o, moveTo: '', busy: false, error: '' };
}
const delTargets = computed(() => orgs.value.filter((o) => o.id !== del.value?.org.id));
async function confirmDelete() {
  const d = del.value;
  if (!d || d.busy) return;
  if (d.org.members && !d.moveTo) {
    d.error = '请选择成员调到哪里';
    return;
  }
  d.busy = true;
  d.error = '';
  try {
    const body = d.org.members ? { moveTo: d.moveTo === 'none' ? null : Number(d.moveTo) } : {};
    const r = await post<{ moved: number }>(`/api/orgs/${d.org.id}/delete`, body);
    const to = d.moveTo === 'none' ? '未分组' : `“${delTargets.value.find((o) => String(o.id) === d.moveTo)?.name ?? ''}”`;
    toast(r.moved ? `已删除“${d.org.name}”，${r.moved} 名成员调到${to}` : `已删除“${d.org.name}”`);
    del.value = null;
    await load();
  } catch (err) {
    d.error = errMsg(err);
  } finally {
    d.busy = false;
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div><h1>组织与邀请</h1><div class="sub">按团队或渠道建组织，把邀请链接或二维码发给兼职；兼职打开链接报名后自动归入该组织</div></div>
      <button class="btn primary" @click="openEdit()"><Icon name="org" /> 新建组织</button>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>

    <div class="stat-row">
      <div class="stat"><div class="label">组织</div><div class="value">{{ orgs.length }}<small>个</small></div></div>
      <div class="stat"><div class="label">成员</div><div class="value">{{ totals.members }}<small>人</small></div></div>
      <div class="stat"><div class="label">新报名</div><div class="value">{{ totals.today }}<small>人今天 · 7 天 {{ totals.week }} 人</small></div></div>
      <div class="stat"><div class="label">7 天内有录音</div><div class="value">{{ totals.active7d }}<small>人</small></div></div>
    </div>

    <div class="panel">
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>组织</th><th>成员</th><th>实际时长 / 待审核</th><th title="最近 7 天有录音的人">7 天活跃</th><th>报名</th><th>邀请</th><th>状态</th><th></th></tr></thead>
          <tbody>
            <tr v-for="o in orgs" :key="o.id" :class="{ off: !o.active }">
              <td>
                <b>{{ o.name }}</b>
                <div v-if="o.leaderName || o.leaderPhone" class="small">负责人 {{ o.leaderName || '—' }}<span v-if="o.leaderPhone" class="mono" style="margin-left: 6px">{{ o.leaderPhone }}</span></div>
                <div v-if="o.note" class="small muted note" :title="o.note">{{ o.note }}</div>
                <div class="small muted">{{ new Date(o.createdAt).toLocaleDateString('zh-CN') }} 创建</div>
              </td>
              <td>
                <RouterLink :to="`/admin/workers?orgId=${o.id}`">{{ o.members }} 人</RouterLink>
                <div v-if="o.disabled" class="small muted">停用 {{ o.disabled }}</div>
              </td>
              <td><b class="ok">{{ fmtHours(o.settledSec) }}</b><div class="small muted">待审 {{ o.reviewSec ? fmtHours(o.reviewSec) : '—' }}</div></td>
              <td>{{ o.active7d }} 人</td>
              <td>
                <span :class="{ ok: o.joinedToday }">今天 {{ o.joinedToday }}</span> · 7 天 {{ o.joined7d }}
                <div class="small muted">{{ o.lastJoinAt ? `最近 ${fmtDateTime(o.lastJoinAt)}` : '还没人报名' }}</div>
              </td>
              <td>
                <div class="row"><span :id="`org-link-${o.id}`" class="mono small link">{{ link(o) }}</span></div>
                <div class="row" style="margin-top: 4px">
                  <button class="btn sm" :disabled="!o.active" @click="copy(o)"><Icon :name="copied === o.id ? 'check' : 'link'" /> {{ copied === o.id ? '已复制' : '复制链接' }}</button>
                  <button class="btn sm" :disabled="!o.active" @click="showQr(o)">二维码</button>
                </div>
              </td>
              <td><span class="tag" :class="o.active ? 'ok' : ''">{{ o.active ? '可报名' : '已停止报名' }}</span></td>
              <td>
                <div class="row">
                  <button class="btn sm" @click="openEdit(o)"><Icon name="edit" :size="12" /> 编辑</button>
                  <button class="btn sm" @click="reset(o)">重置链接</button>
                  <button class="btn sm" :disabled="toggling === o.id" @click="toggle(o)">{{ o.active ? '停止报名' : '开放报名' }}</button>
                  <button class="btn sm danger" @click="openDelete(o)">删除</button>
                </div>
              </td>
            </tr>
            <tr v-if="!orgs.length"><td colspan="8" class="empty">还没有组织，点右上角“新建组织”</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 新建 / 编辑 -->
    <div v-if="edit" class="modal-mask" @click.self="edit = null">
      <div class="modal">
        <div class="modal-head">{{ edit.id ? '编辑组织' : '新建组织' }}</div>
        <div class="modal-body form">
          <label>组织名称<input v-model="edit.name" class="input" maxlength="50" placeholder="如：十堰兼职一组" @keyup.enter="saveEdit" /></label>
          <div class="row2">
            <label>负责人<input v-model="edit.leaderName" class="input" maxlength="20" placeholder="选填，如：张老师" /></label>
            <label>负责人电话<input v-model="edit.leaderPhone" class="input" maxlength="20" placeholder="选填" /></label>
          </div>
          <label>备注<textarea v-model="edit.note" class="input" maxlength="200" rows="2" placeholder="选填，如：哪个渠道、结算方式" /></label>
          <p v-if="edit.id" class="small muted" style="margin: 0">改名不影响邀请链接和成员；结算表、大屏都按新名字显示。</p>
          <p v-if="edit.error" class="banner bad" style="margin-bottom: 0">{{ edit.error }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="edit = null">取消</button>
          <button class="btn primary" :disabled="edit.busy || !edit.name.trim()" @click="saveEdit">{{ edit.busy ? '保存中…' : edit.id ? '保存' : '新建' }}</button>
        </div>
      </div>
    </div>

    <!-- 二维码 -->
    <div v-if="qr" class="modal-mask" @click.self="qr = null">
      <div class="modal">
        <div class="modal-head">“{{ qr.org.name }}”报名二维码</div>
        <div class="modal-body center">
          <img :src="qr.img" alt="报名二维码" class="qr" />
          <p class="small muted">可以直接下载图片发到群里，或在图片上右键复制。重置链接后旧二维码失效。</p>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="qr = null">关闭</button>
          <button class="btn primary" @click="downloadQr"><Icon name="download" /> 下载图片</button>
        </div>
      </div>
    </div>

    <!-- 删除 -->
    <div v-if="del" class="modal-mask" @click.self="del = null">
      <div class="modal">
        <div class="modal-head">删除组织“{{ del.org.name }}”</div>
        <div class="modal-body">
          <template v-if="del.org.members">
            <p style="margin-top: 0">这个组织还有 <b>{{ del.org.members }}</b> 名成员，删除前先把他们调到：</p>
            <select v-model="del.moveTo" class="input" style="width: 100%">
              <option value="" disabled>选择组织</option>
              <option v-for="o in delTargets" :key="o.id" :value="String(o.id)">{{ o.name }}（{{ o.members }} 人）</option>
              <option value="none">未分组</option>
            </select>
            <p class="small muted">成员的录音、实际时长、结算都不变；每个人的变动记录里会记下“组织「{{ del.org.name }}」被删除，调到……”。</p>
          </template>
          <p v-else style="margin-top: 0">这个组织没有成员，删除后不能恢复。</p>
          <p class="small muted">邀请链接和二维码随之失效，打开会提示“链接已失效”。</p>
          <p v-if="del.error" class="banner bad" style="margin-bottom: 0">{{ del.error }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="del = null">取消</button>
          <button class="btn danger" :disabled="del.busy || (!!del.org.members && !del.moveTo)" @click="confirmDelete">{{ del.busy ? '删除中…' : '删除组织' }}</button>
        </div>
      </div>
    </div>
    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk" />
  </div>
</template>

<style scoped>
.link { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; }
.note { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.form { display: flex; flex-direction: column; gap: 10px; }
.form label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--muted); }
.row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.qr { width: 300px; max-width: 100%; border: 1px solid var(--line); border-radius: 8px; }
tr.off td { opacity: .7; }
</style>
