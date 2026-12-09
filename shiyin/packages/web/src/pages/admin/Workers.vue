<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { get, patch, post } from '../../lib/api';
import { durParts, fmtDateTime, fmtHours, GENDER_LABEL } from '../../lib/types';
import { toast } from '../../lib/toast';
import { useAsk } from '../../lib/admin/ask';
import { useClientPage } from '../../lib/admin/page';
import { errMsg, run } from '../../lib/admin/run';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';
import Pager from '../../components/Pager.vue';
import RegionPicker, { type Place } from '../../components/RegionPicker.vue';

interface Worker {
  id: number; displayName: string; phone: string; gender: string; age: number; active: boolean; canReview: boolean; createdAt: string;
  homeProvince: string; homeCity: string; homeCounty: string; locSource: string; orgId: number | null; orgName: string | null;
  recordings: number; settledSec: number; settledVoiceSec: number; reviewSec: number; activeSec: number; forced: number; failedTakes: number;
  activePackages: number; reviewPackages: number; approvedPackages: number; expiredPackages: number; lastRecordedAt: string | null;
  /** 正式批次有效发声（已提交 + 已通过）与账号上限 */
  formalUsedSec: number; formalCapSec: number;
  /** 甲方退回（录音作废，已从实际时长扣除） */
  clientRejected: number; clientRejectedSec: number;
}
interface Org { id: number; name: string }

const workers = ref<Worker[]>([]);
const orgs = ref<Org[]>([]);
const orgFilter = ref('');
const q = ref('');
/** 只放列表加载失败；写操作的结果都用 toast */
const error = ref('');
const secret = ref<{ name: string; password: string } | null>(null);
const picked = ref(new Set<number>());
const moveTo = ref('');
const PAGE = 50;
const { ask, busy: askBusy, open: openAsk, confirm: runAsk, cancel: cancelAsk } = useAsk();

async function load() {
  try {
    [workers.value, orgs.value] = await Promise.all([get<Worker[]>('/api/workers'), get<Org[]>('/api/orgs')]);
    error.value = '';
  } catch (err) {
    error.value = errMsg(err);
  }
}
onMounted(load);

const shown = computed(() => {
  const k = q.value.trim();
  return workers.value.filter((w) =>
    (!orgFilter.value || (orgFilter.value === 'none' ? w.orgId === null : String(w.orgId) === orgFilter.value))
    && (!k || `${w.displayName}${w.phone}${w.homeCounty}`.includes(k)));
});
const { page, paged } = useClientPage(() => shown.value, PAGE);
watch([orgFilter, q], () => (page.value = 1));
/** 每个组织的汇总（不受搜索影响） */
const orgSummary = computed(() => {
  const m = new Map<string, { id: string; name: string; people: number; settled: number; review: number }>();
  // 没有人的组织也列出来（方便确认、导出），未分组放最后
  for (const o of orgs.value) m.set(String(o.id), { id: String(o.id), name: o.name, people: 0, settled: 0, review: 0 });
  for (const w of workers.value) {
    const id = w.orgId === null ? 'none' : String(w.orgId);
    if (!m.has(id)) m.set(id, { id, name: w.orgName ?? '未分组', people: 0, settled: 0, review: 0 });
    const g = m.get(id)!;
    g.people++;
    g.settled += w.settledSec;
    g.review += w.reviewSec;
  }
  const none = m.get('none');
  m.delete('none');
  return none ? [...m.values(), none] : [...m.values()];
});
const totals = computed(() => ({
  people: shown.value.length,
  active: shown.value.filter((w) => w.recordings > 0).length,
  settled: shown.value.reduce((a, w) => a + w.settledSec, 0),
  review: shown.value.reduce((a, w) => a + w.reviewSec, 0),
  recording: shown.value.reduce((a, w) => a + w.activeSec, 0),
}));

function pick(id: number) {
  const s = new Set(picked.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  picked.value = s;
}
const allPicked = computed(() => paged.value.length > 0 && paged.value.every((w) => picked.value.has(w.id)));
function pickAll(on: boolean) {
  const s = new Set(picked.value);
  for (const w of paged.value) on ? s.add(w.id) : s.delete(w.id);
  picked.value = s;
}

/** 真正调接口调整分组；失败抛错，由调用方决定怎么提示 */
async function doMove(ids: number[], orgId: string) {
  const r = await post<{ moved: number }>('/api/workers/move', { ids, orgId: orgId === 'none' ? null : Number(orgId) });
  toast(`已调整 ${r.moved} 人的分组`);
  picked.value = new Set();
  moveTo.value = '';
  await load();
}
/**
 * 调整分组。onFail：失败或取消时调用（行内下拉框用它回滚）。
 * 移出组织要先确认；确认框里失败会弹 toast 并保持打开，用户点取消时再回滚。
 */
function move(ids: number[], orgId: string, onFail?: () => void) {
  if (!ids.length || orgId === '') return onFail?.();
  if (orgId === 'none') {
    openAsk({
      title: `把 ${ids.length} 人移出组织？`, message: '他们会变成“未分组”，不影响已录的时长。', okText: '移出', danger: true,
      run: () => doMove(ids, orgId), onCancel: onFail,
    });
    return;
  }
  void run(() => doMove(ids, orgId)).then((ok) => { if (!ok) onFail?.(); });
}
/** 行内改组织：取消或失败都把下拉框恢复成原来的组织 */
function moveOne(w: Worker, el: HTMLSelectElement) {
  move([w.id], el.value, () => (el.value = w.orgId === null ? 'none' : String(w.orgId)));
}
function toggle(w: Worker) {
  const go = async () => {
    await patch(`/api/users/${w.id}`, { active: !w.active });
    toast(w.active ? `已停用 ${w.displayName}` : `已启用 ${w.displayName}`);
    await load();
  };
  if (!w.active) return void run(go);
  openAsk({ title: `停用 ${w.displayName}？`, message: '停用后无法登录和录音。', okText: '停用', danger: true, run: go });
}
/** 审核权限开关：开了之后这个兼职能进审核工作台（任务包审核、正字表） */
const reviewBusy = ref(new Set<number>());
async function toggleReview(w: Worker, el: HTMLInputElement) {
  const on = !w.canReview;
  reviewBusy.value = new Set(reviewBusy.value).add(w.id);
  const ok = await run(() => patch(`/api/workers/${w.id}/review`, { canReview: on }), on ? `已给 ${w.displayName} 开通审核权限` : `已关闭 ${w.displayName} 的审核权限`);
  if (ok) w.canReview = on;
  else el.checked = w.canReview;
  const s = new Set(reviewBusy.value);
  s.delete(w.id);
  reviewBusy.value = s;
}
function resetPw(w: Worker) {
  openAsk({
    title: `重置 ${w.displayName} 的密码？`, message: '旧密码立即失效，新密码只显示一次。', okText: '重置密码', danger: true,
    run: async () => {
      const r = await post<{ tempPassword: string }>(`/api/users/${w.id}/reset-password`);
      secret.value = { name: `${w.displayName}（${w.phone}）`, password: r.tempPassword };
    },
  });
}
/** 替兼职改家乡 */
const homeEdit = ref<{ w: Worker; place: Place; error: string; busy: boolean } | null>(null);
function editHome(w: Worker) {
  homeEdit.value = { w, place: { province: w.homeProvince ?? '', city: w.homeCity ?? '', county: w.homeCounty ?? '', source: 'manual' }, error: '', busy: false };
}
async function saveHome() {
  const e = homeEdit.value;
  if (!e) return;
  if (!e.place.province || !e.place.county) {
    e.error = '请选择省、市、区县';
    return;
  }
  e.busy = true;
  e.error = '';
  try {
    await patch(`/api/workers/${e.w.id}/home`, { homeProvince: e.place.province, homeCity: e.place.city, homeCounty: e.place.county });
    toast(`已把 ${e.w.displayName} 的家乡改为 ${e.place.province}${e.place.city !== e.place.province ? e.place.city : ''}${e.place.county}`);
    homeEdit.value = null;
    await load();
  } catch (err) {
    e.error = (err as Error).message;
  } finally {
    e.busy = false;
  }
}

/** 导出结算表（Excel）：按当前选中的组织，可选审核通过日期范围 */
const settle = ref<{ from: string; to: string } | null>(null);
const settleScope = computed(() => (orgFilter.value === '' ? '全部组织' : orgSummary.value.find((g) => g.id === orgFilter.value)?.name ?? ''));
const settleBad = computed(() => !!settle.value && !!settle.value.from && !!settle.value.to && settle.value.from > settle.value.to);
const settleUrl = computed(() => {
  const p = new URLSearchParams();
  if (orgFilter.value) p.set('orgId', orgFilter.value);
  if (settle.value?.from) p.set('from', settle.value.from);
  if (settle.value?.to) p.set('to', settle.value.to);
  const qs = p.toString();
  return `/api/workers/settlement.xlsx${qs ? `?${qs}` : ''}`;
});
function monthRange(offset: number) {
  const d = new Date();
  const a = new Date(d.getFullYear(), d.getMonth() + offset, 1);
  const b = new Date(d.getFullYear(), d.getMonth() + offset + 1, 0);
  const iso = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  settle.value = { from: iso(a), to: iso(b) };
}

const home = (w: Worker) => (w.homeCounty ? `${w.homeCity && w.homeCity !== w.homeProvince ? w.homeCity : w.homeProvince} · ${w.homeCounty}` : '—');
const who = (w: Worker) => [w.gender ? GENDER_LABEL[w.gender] : '', w.age ? `${w.age} 岁` : ''].filter(Boolean).join(' · ') || '—';
</script>

<template>
  <div>
    <div class="page-head">
      <div><h1>兼职人员</h1><div class="sub">时长按真实录音时长（音频文件时长）计算。<b>实际时长</b>只算审核通过的任务包；超时释放、被收回、作废的不计。</div></div>
      <button class="btn primary" @click="settle = { from: '', to: '' }"><Icon name="download" /> 导出结算表</button>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>
    <div v-if="secret" class="banner ok row between">
      <span><b>{{ secret.name }}</b> 的新密码：<code class="mono">{{ secret.password }}</code>（只显示这一次，登录后须修改）</span>
      <button class="btn sm" @click="secret = null">知道了</button>
    </div>

    <div class="stat-row">
      <div class="stat"><div class="label">兼职人数</div><div class="value">{{ totals.people }}<small>人，有录音 {{ totals.active }}</small></div></div>
      <div class="stat"><div class="label">实际时长（已通过）</div><div class="value ok">{{ durParts(totals.settled)[0] }}<small>{{ durParts(totals.settled)[1] }}</small></div></div>
      <div class="stat"><div class="label">待审核</div><div class="value">{{ durParts(totals.review)[0] }}<small>{{ durParts(totals.review)[1] }}</small></div></div>
      <div class="stat"><div class="label">录制中</div><div class="value">{{ durParts(totals.recording)[0] }}<small>{{ durParts(totals.recording)[1] }}</small></div></div>
    </div>

    <div class="orgs">
      <button class="org" :class="{ on: orgFilter === '' }" @click="orgFilter = ''"><b>全部</b><span>{{ workers.length }} 人</span></button>
      <button v-for="g in orgSummary" :key="g.id" class="org" :class="{ on: orgFilter === g.id }" @click="orgFilter = g.id">
        <b>{{ g.name }}</b><span>{{ g.people }} 人 · 实际 {{ fmtHours(g.settled) }}</span>
      </button>
    </div>

    <div class="panel">
      <div class="toolbar">
        <div class="search"><Icon name="search" /><input v-model="q" class="input" placeholder="姓名、手机号、区县" /></div>
        <span class="grow" />
        <template v-if="picked.size">
          <span class="small">已选 {{ picked.size }} 人，调整到</span>
          <select v-model="moveTo" class="input">
            <option value="" disabled>选择组织</option>
            <option v-for="o in orgs" :key="o.id" :value="String(o.id)">{{ o.name }}</option>
            <option value="none">（移出组织）</option>
          </select>
          <button class="btn sm primary" :disabled="!moveTo" @click="move([...picked], moveTo)">确定</button>
          <button class="btn sm" @click="picked = new Set()">取消</button>
        </template>
        <button v-else class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr>
            <th style="width: 28px"><input type="checkbox" :checked="allPicked" :disabled="!paged.length" @change="pickAll(($event.target as HTMLInputElement).checked)" /></th>
            <th>姓名</th><th>组织</th><th>家乡</th><th>实际时长</th><th title="正式批次有效发声（已提交待审 + 已通过）/ 账号上限；超出上限的部分不计入结算，领包时会超上限的包不让领">正式额度</th><th>待审核 / 录制中</th><th>任务包<br /><span class="th-sub">通过 / 待审 / 进行</span></th><th>超时 / 强制</th><th>最近录音</th><th>审核权限</th><th></th>
          </tr></thead>
          <tbody>
            <tr v-for="w in paged" :key="w.id" :class="{ off: !w.active }">
              <td><input type="checkbox" :checked="picked.has(w.id)" @change="pick(w.id)" /></td>
              <td><b>{{ w.displayName }}</b><span v-if="w.canReview" class="tag blue" style="margin-left: 4px">审核员</span><div class="small muted">{{ w.phone }}</div><div class="small muted">{{ who(w) }}</div></td>
              <td>
                <select class="input inline" :value="w.orgId === null ? 'none' : String(w.orgId)" title="调整所属组织" @change="moveOne(w, $event.target as HTMLSelectElement)">
                  <option v-for="o in orgs" :key="o.id" :value="String(o.id)">{{ o.name }}</option>
                  <option value="none">未分组</option>
                </select>
              </td>
              <td>
                <button class="home-btn" title="修改家乡" @click="editHome(w)">{{ home(w) }}<Icon name="edit" :size="12" /></button>
                <span v-if="w.locSource === 'gps'" class="tag" style="margin-left: 4px" title="注册时用定位获取"><Icon name="location" :size="12" /></span>
              </td>
              <td><b class="ok">{{ fmtHours(w.settledSec) }}</b><div v-if="w.clientRejected" class="small bad" :title="`甲方退回 ${w.clientRejected} 句，录音已作废，${fmtHours(w.clientRejectedSec)} 已从实际时长扣除（明细见结算表“甲方退回明细”）`">甲方退回 {{ w.clientRejected }} 句 −{{ fmtHours(w.clientRejectedSec) }}</div></td>
              <td :class="{ bad: w.formalUsedSec >= w.formalCapSec, warn: w.formalUsedSec < w.formalCapSec && w.formalUsedSec >= w.formalCapSec * 0.9 }">{{ fmtHours(w.formalUsedSec) }} / {{ fmtHours(w.formalCapSec) }}</td>
              <td>{{ w.reviewSec ? fmtHours(w.reviewSec) : '—' }}<div class="small muted">{{ w.activeSec ? fmtHours(w.activeSec) : '—' }}</div></td>
              <td>{{ w.approvedPackages }} / {{ w.reviewPackages }} / {{ w.activePackages }}</td>
              <td><span :class="w.expiredPackages ? 'warn' : 'muted'">{{ w.expiredPackages }}</span> / <span :class="w.forced ? 'warn' : 'muted'">{{ w.forced }}</span></td>
              <td class="small muted">{{ fmtDateTime(w.lastRecordedAt) }}<div v-if="!w.active"><span class="tag bad">已停用</span></div></td>
              <td>
                <label class="switch" :title="w.canReview ? '关闭审核权限' : '开通审核权限：可审核任务包、编辑方言文本和正字表'">
                  <input type="checkbox" :checked="w.canReview" :disabled="reviewBusy.has(w.id)" @change="toggleReview(w, $event.target as HTMLInputElement)" />
                  <span class="slider" />
                </label>
              </td>
              <td>
                <div class="row">
                  <RouterLink class="btn sm" :to="`/admin/recordings?recorderId=${w.id}&name=${encodeURIComponent(w.displayName)}&status=all`">录音</RouterLink>
                  <button class="btn sm" @click="resetPw(w)">重置密码</button>
                  <button class="btn sm" :class="w.active ? 'danger' : ''" @click="toggle(w)">{{ w.active ? '停用' : '启用' }}</button>
                </div>
              </td>
            </tr>
            <tr v-if="!paged.length"><td colspan="12" class="empty">{{ workers.length ? '没有符合条件的兼职' : '还没有兼职。在“组织与邀请”里生成邀请链接发给兼职。' }}</td></tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="shown.length > PAGE" v-model:page="page" :size="PAGE" :total="shown.length" />
    </div>

    <div v-if="homeEdit" class="modal-mask" @click.self="homeEdit = null">
      <div class="modal">
        <div class="modal-head">修改 {{ homeEdit.w.displayName }} 的家乡</div>
        <div class="modal-body">
          <p class="small muted" style="margin-top: 0">家乡决定他能领哪个区县的任务包。只影响以后领的包，已领过、已提交的包和导出的发音人信息不变。有进行中的任务包时不能改。</p>
          <p class="small">现在：<b>{{ home(homeEdit.w) }}</b></p>
          <RegionPicker v-model="homeEdit.place" />
          <p v-if="homeEdit.error" class="banner bad" style="margin-bottom: 0">{{ homeEdit.error }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="homeEdit = null">取消</button>
          <button class="btn primary" :disabled="homeEdit.busy || !homeEdit.place.county" @click="saveHome">保存</button>
        </div>
      </div>
    </div>

    <div v-if="settle" class="modal-mask" @click.self="settle = null">
      <div class="modal">
        <div class="modal-head">导出结算表（Excel）</div>
        <div class="modal-body">
          <p class="small" style="margin-top: 0">范围：<b>{{ settleScope }}</b><span class="muted">（在上方点组织卡片可以只导出一个组织）</span></p>
          <div class="row" style="gap: 8px; align-items: center; flex-wrap: wrap">
            <span class="small">审核通过日期</span>
            <input v-model="settle.from" type="date" class="input" :class="{ invalid: settleBad }" style="width: 150px" />
            <span class="small">至</span>
            <input v-model="settle.to" type="date" class="input" :class="{ invalid: settleBad }" style="width: 150px" />
          </div>
          <div class="row" style="gap: 6px; margin-top: 8px">
            <button class="btn sm" @click="monthRange(0)">本月</button>
            <button class="btn sm" @click="monthRange(-1)">上月</button>
            <button class="btn sm" @click="settle = { from: '', to: '' }">不限日期</button>
          </div>
          <p v-if="settleBad" class="small bad">开始日期不能晚于结束日期</p>
          <p class="small muted" style="margin-bottom: 0">
            每人一行：实际时长（小时 / 分钟）、有效发声、通过的任务包和录音条数、强制提交、待审核、录制中、超时次数；第二页是每个通过的任务包明细，方便对账。
            日期按任务包<b>审核通过的时间</b>（北京时间，含首尾两天）筛选；不填就是全部。待审核、录制中是导出那一刻的数字。
          </p>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="settle = null">取消</button>
          <a class="btn primary" :class="{ disabled: settleBad }" :href="settleBad ? undefined : settleUrl" download @click="!settleBad && (settle = null)"><Icon name="download" /> 下载</a>
        </div>
      </div>
    </div>

    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk" />
  </div>
</template>

<style scoped>
table.grid td, table.grid th { white-space: nowrap; }
.th-sub { font-size: 11px; color: var(--faint); }
tr.off td { opacity: .55; }
.switch { position: relative; display: inline-block; width: 34px; height: 20px; vertical-align: middle; cursor: pointer; }
.switch input { opacity: 0; width: 0; height: 0; position: absolute; }
.switch .slider { position: absolute; inset: 0; border-radius: 10px; background: #d1d5db; transition: background .15s; }
.switch .slider::before { content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, .2); transition: transform .15s; }
.switch input:checked + .slider { background: var(--accent); }
.switch input:checked + .slider::before { transform: translateX(14px); }
.switch input:disabled + .slider { opacity: .5; }
.stat .value.ok { color: var(--green); }
.orgs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
.org { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 8px 14px; border: 1px solid var(--line); border-radius: var(--radius-lg); background: #fff; font-size: 13px; color: var(--ink-2); }
.org span { font-size: 12px; color: var(--muted); }
.org.on { border-color: var(--accent); background: var(--accent-weak); }
.org.on b { color: var(--accent); }
.search { position: relative; display: flex; align-items: center; }
.search svg { position: absolute; left: 9px; color: var(--faint); }
.search .input { padding-left: 30px !important; width: 220px !important; }
.input.inline { height: 28px !important; padding: 0 6px !important; font-size: 13px; width: auto; margin: 0; border-color: transparent; background: transparent; cursor: pointer; }
.home-btn { display: inline-flex; align-items: center; gap: 4px; border: 0; background: none; padding: 2px 4px; margin: -2px -4px; border-radius: 4px; color: inherit; font: inherit; cursor: pointer; }
.home-btn svg { color: var(--faint); opacity: .5; }
.home-btn:hover { background: var(--accent-weak); }
.home-btn:hover svg { opacity: 1; }
.input.inline:hover { border-color: var(--line); background: #fff; }
</style>
