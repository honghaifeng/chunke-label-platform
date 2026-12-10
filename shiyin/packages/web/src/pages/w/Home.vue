<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { get, post } from '../../lib/api';
import { auth, logout } from '../../lib/auth';
import { useNow } from '../../lib/now';
import { CLAIM_OUTCOME, fmtDateTime, fmtHours, fmtLeft, fmtLimit, leftUrgent, pkgName } from '../../lib/types';
import Icon from '../../components/Icon.vue';
import QueueBar from '../../components/QueueBar.vue';
import QueueNotices from '../../components/QueueNotices.vue';

interface Pkg {
  id: number; seq: number; name: string | null; size: number; status: 'open' | 'claimed' | 'submitted' | 'approved'; batchName: string; phase: string;
  province: string; city: string; county: string; dialect: string; recorded: number; durationSec: number; refSec: number;
  claimedAt: string | null; deadlineAt: string | null; reviewedAt: string | null; reviewNote: string | null; returnedCount: number;
}
interface Lost { id: number; outcome: string; endedAt: string; seq: number; batchName: string; county: string }
interface Stats { recordings: number; settledSec: number; reviewSec: number; activeSec: number; forced: number; approvedPackages: number }
interface Me { displayName: string; orgName: string | null; homeProvince: string; homeCity: string; homeCounty: string; stats: Stats }
/** 正式录音额度：每个账号正式批次有效发声最多 capSec（默认 2 小时） */
interface Quota { capSec: number; usedSec: number; reservedSec: number; remainingSec: number }
interface Data { matched: boolean; maxActive: number; packageHours: number; mine: Pkg[]; available: Pkg[]; lost: Lost[]; quota: Quota }

const router = useRouter();
const now = useNow();
const me = ref<Me | null>(null);
const data = ref<Data | null>(null);
const error = ref('');
const claiming = ref<number | null>(null);

const active = computed(() => data.value?.mine.filter((p) => p.status === 'claimed') ?? []);
const history = computed(() => data.value?.mine.filter((p) => p.status === 'submitted' || p.status === 'approved') ?? []);
/** 正式包的参考时长超过剩余额度：不能领 */
const overQuota = (p: Pkg) => p.phase === '正式' && !!data.value && p.refSec > data.value.quota.remainingSec;
const full = computed(() => active.value.length >= (data.value?.maxActive ?? 1));
/** 可领的包很多时先显示前几个（都是同一区县的句子，抢哪个都一样），需要再展开 */
const SHOW = 5;
const showAll = ref(false);
const availableShown = computed(() => (showAll.value ? data.value?.available ?? [] : (data.value?.available ?? []).slice(0, SHOW)));
const HISTORY = 5;
const historyAll = ref(false);
const historyShown = computed(() => (historyAll.value ? history.value : history.value.slice(0, HISTORY)));

async function load() {
  error.value = '';
  try {
    [me.value, data.value] = await Promise.all([get<Me>('/api/w/me'), get<Data>('/api/w/packages')]);
  } catch (err) {
    error.value = (err as Error).message;
  }
}
onMounted(load);

async function claim(p: Pkg) {
  if (!confirm(`领取后需在 ${fmtLimit(data.value?.packageHours ?? 12)}内录完并提交，超时会自动释放，已录的不计时长。\n\n确定领取吗？`)) return;
  claiming.value = p.id;
  error.value = '';
  try {
    await post(`/api/w/packages/${p.id}/claim`);
    await router.push(`/w/p/${p.id}`);
  } catch (err) {
    error.value = (err as Error).message;
    await load();
  } finally {
    claiming.value = null;
  }
}

async function out() {
  // 还有没传完的录音时 logout 会先确认，取消就不退出
  if (!(await logout())) return;
  await router.replace('/login');
}
const place = (p: { city?: string; province?: string; county: string }) => `${p.city || p.province} · ${p.county}`;
</script>

<template>
  <div class="page">
    <div class="top">
      <div class="brand">拾音<small>{{ auth.user?.displayName }}</small></div>
      <div class="row"><QueueBar quiet /><RouterLink class="btn sm" to="/w/me"><Icon name="user" /> 我的</RouterLink><button class="btn sm" title="退出登录" @click="out"><Icon name="logout" /></button></div>
    </div>
    <QueueNotices />
    <p v-if="error" class="banner bad">{{ error }}</p>
    <!-- 管理员给开了审核权限的兼职：进后台审核任务包、维护正字表 -->
    <RouterLink v-if="auth.user?.canReview" to="/admin/review" class="card review-entry">
      <Icon name="check" />
      <div class="grow"><b>审核工作台</b><div class="small muted">审核任务包、维护正字表、看语音明细和数据大屏（建议用电脑打开）</div></div>
      <Icon name="chevron" />
    </RouterLink>

    <div v-if="me" class="card summary">
      <div class="row between">
        <div>
          <div class="muted small">家乡</div>
          <b>{{ me.homeProvince }}{{ me.homeCity && me.homeCity !== me.homeProvince ? me.homeCity : '' }}{{ me.homeCounty }}</b>
        </div>
        <span v-if="me.orgName" class="tag blue">{{ me.orgName }}</span>
      </div>
      <div class="nums">
        <div><span class="v ok">{{ fmtHours(me.stats.settledSec) }}</span><span class="l">实际时长</span></div>
        <div><span class="v">{{ fmtHours(me.stats.reviewSec) }}</span><span class="l">待审核</span></div>
        <div v-if="data" title="正式录音每个账号最多这么多（按有效发声算，已提交和已通过的都算；超出部分不计时长）"><span class="v" :class="{ bad: data.quota.remainingSec < 60 }">{{ fmtHours(data.quota.remainingSec) }}</span><span class="l">正式额度剩余</span></div>
      </div>
    </div>

    <div v-for="l in data?.lost ?? []" :key="`${l.id}-${l.endedAt}`" class="banner warn small">
      {{ l.county }} 第 {{ l.seq }} 包{{ l.outcome === 'expired' ? '超时没提交，已自动释放' : l.outcome === 'voided' ? '审核未通过，已作废' : '已被管理员重新委派给其他人' }}（{{ fmtDateTime(l.endedAt) }}），这个包里录的不计时长。
    </div>

    <template v-if="active.length">
      <h2 class="section">进行中的任务包</h2>
      <RouterLink v-for="p in active" :key="p.id" :to="`/w/p/${p.id}`" class="card pkg">
        <div class="row between">
          <b>{{ place(p) }} · {{ pkgName(p) }}</b>
          <span class="tag" :class="p.returnedCount ? 'warn' : 'blue'">{{ p.returnedCount ? '退回修改' : '进行中' }}</span>
        </div>
        <div class="muted small">{{ p.batchName }} · {{ p.dialect }}</div>
        <p v-if="p.reviewNote" class="note small">管理员：{{ p.reviewNote }}</p>
        <div class="row" style="margin-top: 8px">
          <div class="progress grow"><div :style="{ width: `${(p.recorded / p.size) * 100}%` }" /></div>
          <span class="small">{{ p.recorded }}/{{ p.size }}</span>
        </div>
        <div class="row between" style="margin-top: 8px">
          <span v-if="!p.deadlineAt" class="small warn"><Icon name="clock" :size="13" /> 退回重录，不限时</span>
          <span v-else class="small" :class="leftUrgent(p.deadlineAt, now) ? 'bad' : 'muted'"><Icon name="clock" :size="13" /> 剩 {{ fmtLeft(p.deadlineAt, now) }}</span>
          <span class="go">继续录音 <Icon name="chevron" /></span>
        </div>
      </RouterLink>
    </template>

    <h2 class="section">可领取的任务包</h2>
    <p v-if="data && !data.matched" class="banner warn">你家乡所在的区县暂时没有录音任务。<RouterLink to="/w/me">检查家乡设置</RouterLink></p>
    <p v-else-if="data && !data.available.length" class="muted small">暂时没有可领的任务包，晚点再来看看。</p>
    <div v-else-if="data && full" class="card waiting small">
      {{ me?.homeCounty }}还有 <b>{{ data.available.length }}</b> 个任务包可领。先把进行中的任务包录完提交，才能领新的。
    </div>
    <template v-else-if="data">
      <p class="muted small">共 {{ data.available.length }} 个，领哪个都可以。领取后需在 {{ fmtLimit(data.packageHours) }}内录完提交。</p>
      <div v-for="p in availableShown" :key="p.id" class="card pkg">
        <div class="row between"><b>{{ place(p) }} · {{ pkgName(p) }}</b><span class="tag">{{ p.size }} 句</span></div>
        <div class="muted small">{{ p.batchName }} · {{ p.dialect }} · {{ p.phase }}<template v-if="p.refSec"> · 参考时长约 {{ fmtHours(p.refSec) }}</template></div>
        <p v-if="overQuota(p)" class="note small">正式录音每个账号最多 {{ fmtHours(data.quota.capSec) }}，你还剩 {{ fmtHours(data.quota.remainingSec) }}，这个包放不下，不能领。</p>
        <button class="btn primary block" style="margin-top: 10px" :disabled="claiming !== null || full || overQuota(p)" @click="claim(p)">
          {{ claiming === p.id ? '抢单中…' : overQuota(p) ? '超出剩余额度' : '抢单' }}
        </button>
      </div>
      <button v-if="data.available.length > SHOW" class="btn block more" @click="showAll = !showAll">
        {{ showAll ? '收起' : `显示全部（还有 ${data.available.length - SHOW} 个）` }}
      </button>
    </template>

    <template v-if="history.length">
      <h2 class="section">已提交</h2>
      <div class="card list">
        <div v-for="p in historyShown" :key="p.id" class="li">
          <div>
            <div>{{ place(p) }} · {{ pkgName(p) }}</div>
            <div class="muted small">{{ p.size }} 句 · {{ fmtHours(p.durationSec) }}</div>
          </div>
          <span class="tag" :class="p.status === 'approved' ? 'ok' : 'warn'">{{ p.status === 'approved' ? '已通过' : '待审核' }}</span>
        </div>
        <button v-if="history.length > HISTORY" class="li more-link" @click="historyAll = !historyAll">{{ historyAll ? '收起' : `查看全部 ${history.length} 个` }}</button>
      </div>
    </template>
    <p class="muted small foot">录音时长在任务包审核通过后计入实际时长。{{ CLAIM_OUTCOME.expired }}、被收回的任务包里录的不计时长。</p>
  </div>
</template>

<style scoped>
.review-entry { display: flex; align-items: center; gap: 12px; color: var(--ink); text-decoration: none; border-color: #bfdbfe; background: var(--accent-weak); }
.review-entry > :deep(svg:first-child) { color: var(--accent); flex: none; }
.summary .nums { display: grid; grid-template-columns: 1fr 1fr; margin-top: 12px; border-top: 1px solid #f3f4f6; padding-top: 10px; }
.nums div { display: flex; flex-direction: column; }
.nums .v { font-size: 20px; font-weight: 600; }
.nums .v.ok { color: var(--green); }
.nums .l { font-size: 12px; color: var(--muted); }
.pkg { display: block; text-decoration: none; color: inherit; }
.go { display: inline-flex; align-items: center; gap: 2px; color: var(--accent); font-size: 13px; }
.note { margin: 8px 0 0; padding: 6px 10px; background: var(--amber-weak); border-radius: 6px; color: #92400e; }
.list { padding: 4px 14px; }
.li { display: flex; align-items: center; justify-content: space-between; padding: 10px 0; font-size: 14px; }
.li + .li { border-top: 1px solid #f3f4f6; }
.foot { text-align: center; margin: 18px 0 8px; }
.waiting { color: var(--ink-2); line-height: 1.6; }
.more { margin-bottom: 12px; color: var(--accent); }
.more-link { width: 100%; justify-content: center; border: 0; background: none; color: var(--accent); font-size: 13px; }
.small :deep(svg) { vertical-align: -2px; }
</style>
