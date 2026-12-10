<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { NOISE_SCENES } from '@shiyin/shared';
import { ApiError, get, post } from '../../lib/api';
import { auth, homeFor, login } from '../../lib/auth';
import { drainRecordings, enqueueRecording, pendingBySentence, recQueue, removeByPackage } from '../../lib/recordingQueue';
import { toast } from '../../lib/toast';
import { uuid } from '../../lib/uuid';
import { useTake } from '../../lib/useTake';
import { CATEGORY_LABEL, fmtLeft, leftUrgent, pkgName } from '../../lib/types';
import { useNow } from '../../lib/now';
import Icon from '../../components/Icon.vue';
import QueueBar from '../../components/QueueBar.vue';
import QueueNotices from '../../components/QueueNotices.vue';

interface Item { sentenceId: number; seq: number; textDialect: string; textMandarin: string; category: string; status: string; recordingId: string | null; forced: boolean | null; refSec: number | null;
  /** 被退回需要重录时的问题标签（没勾标签为 []；没被退回为 null） */
  reviewTags?: string[] | null }
interface Pkg {
  id: number; seq: number; name: string | null; size: number; status: string; batchName: string; province: string; city: string; county: string; dialect: string;
  deadlineAt: string | null; reviewNote: string | null; returnedCount: number;
}

const now = useNow();
const route = useRoute();
const router = useRouter();
const pid = Number(route.params.id);
const pkg = ref<Pkg | null>(null);
const items = ref<Item[]>([]);
const pending = ref(new Map<number, { forced: boolean; failed: boolean }>());
const cur = ref(0);
const loadError = ref('');
const msg = ref('');
/** 非空：任务包已不在本人名下（超时释放 / 被收回），录音按钮锁住 */
const lost = ref('');
/** 后台刷新任务包失败（非网络原因）的提示 */
const refreshError = ref('');
/** 本条录音写入本地队列失败的提示（录音保留在页面上，不丢） */
const saveError = ref('');
const saving = ref(false);

const noiseKey = `shiyin.noise.p${pid}`;
const noiseScene = ref<string>((NOISE_SCENES as readonly string[]).includes(localStorage.getItem(noiseKey) ?? '') ? localStorage.getItem(noiseKey)! : '无');
watch(noiseScene, (v) => localStorage.setItem(noiseKey, v));

const take = useTake();
const item = computed(() => items.value[cur.value] ?? null);

type St = 'done' | 'forced' | 'pending' | 'todo';
function stateOf(it: Item): St {
  const p = pending.value.get(it.sentenceId);
  if (p && !p.failed) return 'pending';
  if (it.status === 'done') return it.forced ? 'forced' : 'done';
  return 'todo';
}
const counts = computed(() => {
  const c = { done: 0, pending: 0, todo: 0 };
  for (const it of items.value) {
    const s = stateOf(it);
    if (s === 'pending') c.pending++;
    else if (s === 'todo') c.todo++;
    else c.done++;
  }
  return c;
});

async function refreshPending() {
  pending.value = await pendingBySentence();
}

/**
 * 拉取任务包。401 不跳登录页（页面上可能有还没提交的录音），改为在当前页弹出登录；
 * 404 说明任务包已不在本人名下，锁住录音。返回是否成功。
 */
async function fetchPkg(): Promise<boolean> {
  try {
    const d = await get<{ package: Pkg; items: Item[] }>(`/api/w/packages/${pid}`, { noAuthRedirect: true });
    pkg.value = d.package;
    items.value = d.items;
    lost.value = '';
    refreshError.value = '';
    loadError.value = '';
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) recQueue.needLogin = true;
    else if (err instanceof ApiError && err.status === 404) lost.value = err.message || '这个任务包已不在你名下（可能超时被释放或被管理员收回）';
    else if (!pkg.value) loadError.value = (err as Error).message;
    else if (err instanceof ApiError) refreshError.value = `刷新任务包失败：${err.message}`;
    // 已有数据时网络不通不打扰，下次再刷
    return false;
  }
}

async function load() {
  loadError.value = '';
  if (!(await fetchPkg())) return;
  await refreshPending();
  const next = items.value.findIndex((it) => stateOf(it) === 'todo');
  go(next >= 0 ? next : 0);
}

/** 刷新任务包和待上传标记。任务包拉取失败时不动待上传标记，免得已传完的句子被误显示成“未录” */
async function sync(): Promise<boolean> {
  const ok = await fetchPkg();
  if (ok) await refreshPending().catch(() => {});
  return ok;
}

/** 任务包超时或被收回后锁住录音 */
const locked = computed(() => !!lost.value);
/** 本地时间已过截止时间：去服务端确认一次（服务端会释放超时的任务包并返回 404） */
const pastDeadline = computed(() => !!pkg.value?.deadlineAt && pkg.value.status === 'claimed' && new Date(pkg.value.deadlineAt).getTime() <= now.value);
watch(pastDeadline, (v) => {
  if (v) void sync();
});

function go(i: number) {
  if (take.busy.value) return;
  if (saveError.value && take.result.value && !confirm('刚才这条录音没有保存成功，切换句子会丢弃它。确定切换吗？')) return;
  take.reset();
  saveError.value = '';
  cur.value = i;
}

function nextTodo() {
  const n = items.value.length;
  for (let k = 1; k <= n; k++) {
    const i = (cur.value + k) % n;
    if (stateOf(items.value[i]) === 'todo') return go(i);
  }
  go(cur.value); // 全部录完了：停在当前
}

async function submitTake(forced: boolean) {
  const r = take.result.value;
  const it = item.value;
  if (!r || !it || saving.value || locked.value) return;
  if (forced && !confirm('这条没通过机检。强制提交会被标记出来，审核时可能被判无效。\n\n确定强制提交吗？（建议先重录）')) return;
  const uid = auth.user?.id;
  saveError.value = '';
  saving.value = true;
  let mode: 'queued' | 'direct';
  try {
    if (uid == null) throw new Error('未登录');
    mode = await enqueueRecording(
      {
        id: uuid(), sentenceId: it.sentenceId, speakerId: 0, transcript: it.textDialect, noiseScene: noiseScene.value,
        clientCreatedAt: new Date().toISOString(), clientAnalysis: r.final, device: take.deviceInfo(), forced,
        label: `${pkg.value ? pkgName(pkg.value) : ''}第 ${cur.value + 1} 句`,
      },
      r.wav,
      { userId: uid, packageId: pid },
    );
  } catch (err) {
    // 本地存不进、直接上传也失败（多半是网络不通）：保留这条录音，让兼职再点一次
    console.error('录音保存失败', err);
    saveError.value = `保存失败：${(err as Error).message}。请不要离开页面，检查网络后再点一次提交；多次失败请截图联系管理员。`;
    return;
  } finally {
    saving.value = false;
  }
  if (mode === 'direct') {
    // 已直接传到服务器：重新拉任务包，这句显示为已录
    await sync();
  } else {
    await refreshPending().catch(() => {});
  }
  nextTodo();
}

// 录音保存失败时，离开页面前确认（这条录音只在页面内存里）
onBeforeRouteLeave(() => {
  if (saveError.value && take.result.value) return confirm('刚才这条录音没有保存成功，离开页面会丢失。确定离开吗？');
  return true;
});

function onMain() {
  if (locked.value && take.phase.value !== 'speaking') return;
  if (take.phase.value === 'idle' || take.phase.value === 'review') {
    saveError.value = ''; // 主动重录，上一条不要了
    void take.start();
  }
  else if (take.phase.value === 'speaking') void take.stop();
}
const buttonText = computed(() => ({
  opening: '麦克风准备中…', arming: '准备…', speaking: '说完了，停止', finishing: '收尾中…', processing: '检测中…', review: '重录', idle: '开始录音',
})[take.phase.value]);
/** 没有说话声、录音被中断、麦克风被收回（纯数字静音）的录音没有用，不能强制提交，只能重录 */
const unforceable = computed(() => take.issues.value.find((i) => i.code === 'interrupted' || i.code === 'digital_silence' || i.code === 'no_voice') ?? null);

/** 页面内的写操作遇到 401：不跳走，弹出登录 */
function handleActionError(err: unknown) {
  if (err instanceof ApiError && err.status === 401) {
    recQueue.needLogin = true;
    openLogin();
    return;
  }
  msg.value = (err as Error).message;
  if (err instanceof ApiError && err.status === 404) void sync();
}

async function submitPackage() {
  msg.value = '';
  try {
    await post(`/api/w/packages/${pid}/submit`, undefined, { noAuthRedirect: true });
    await router.replace('/w');
  } catch (err) {
    handleActionError(err);
  }
}
async function release() {
  const n = counts.value.done + counts.value.pending;
  if (!confirm(n ? `放弃这个任务包？已录的 ${n} 句会作废、不计时长，别人可以重新领走。` : '放弃这个任务包？放弃后别人可以领走。')) return;
  msg.value = '';
  try {
    await post(`/api/w/packages/${pid}/release`, undefined, { noAuthRedirect: true });
  } catch (err) {
    handleActionError(err);
    return;
  }
  // 服务端已作废这个包：清掉队列里这个包还没传的录音，免得反复上传被拒
  await removeByPackage(pid, items.value.map((it) => it.sentenceId)).catch(() => {});
  await router.replace('/w');
}

// 上传成功 / 被拒收后刷新服务端状态（不然被拒收的句子会一直卡在“待上传”）。
// 不再每传一条就重拉整个任务包：先记下，等这一轮上传结束（队列空闲）再刷新一次。
let pkgDirty = false;
watch(() => [recQueue.uploaded, recQueue.dropped], () => {
  pkgDirty = true;
  if (!recQueue.uploading) void syncAfterUpload();
});
watch(() => recQueue.uploading, (u) => {
  if (!u && pkgDirty) void syncAfterUpload();
});
async function syncAfterUpload() {
  pkgDirty = false;
  if (!(await sync())) pkgDirty = true; // 没刷成功，下一轮上传结束时再试
}
// 删除被拒收的录音后，这句恢复成“未录”
watch(() => recQueue.failed.length, () => void refreshPending().catch(() => {}));
// 队列发现任务包已不在名下 / 已提交：立即刷新
watch(() => recQueue.packageAlert, () => {
  if (recQueue.lostPackageId === null || recQueue.lostPackageId === pid) void sync();
});

// 从后台切回前台：任务包可能在这期间超时或被收回，重新拉一次
function onVisible() {
  if (document.visibilityState === 'visible') void sync();
}

// ---- 登录过期：在当前页重新登录，不离开页面，页面上的录音不丢 ----
const loginOpen = ref(false);
const loginName = ref('');
const loginPwd = ref('');
const loginError = ref('');
const loginBusy = ref(false);
function openLogin() {
  loginName.value = auth.user?.username ?? localStorage.getItem('shiyin.lastUser') ?? '';
  loginPwd.value = '';
  loginError.value = '';
  loginOpen.value = true;
}
async function doLogin() {
  const prevId = auth.user?.id ?? null;
  loginError.value = '';
  loginBusy.value = true;
  try {
    const u = await login(loginName.value.trim(), loginPwd.value);
    localStorage.setItem('shiyin.lastUser', loginName.value.trim());
    loginOpen.value = false;
    loginPwd.value = '';
    recQueue.needLogin = false;
    if (prevId !== null && u.id !== prevId) {
      // 换了账号：这个任务包不属于新账号
      toast('你登录的是另一个账号，这个任务包不属于它，已回到首页', 'bad');
      await router.replace(homeFor(u));
      return;
    }
    if (u.mustChangePassword) {
      await router.replace('/change-password');
      return;
    }
    toast('已重新登录，录音继续上传');
    void drainRecordings(true);
    await sync();
  } catch (err) {
    loginError.value = (err as Error).message;
  } finally {
    loginBusy.value = false;
  }
}
// 登录过期时自动弹一次登录框（关掉后横幅上还有入口）
watch(() => recQueue.needLogin, (v) => {
  if (v && !loginOpen.value) openLogin();
});

onMounted(() => {
  void load();
  document.addEventListener('visibilitychange', onVisible);
  if (recQueue.needLogin) openLogin();
});
onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisible));
</script>

<template>
  <div class="page">
    <div class="top">
      <RouterLink class="back" to="/w"><Icon name="back" /> 任务</RouterLink>
      <QueueBar />
    </div>
    <div v-if="recQueue.needLogin" class="banner bad alert">
      <b>登录已过期</b>，已录的录音都还在手机里，不会丢。重新登录后自动继续上传。
      <button class="btn primary sm" style="margin-top: 6px" @click="openLogin">在本页重新登录</button>
    </div>
    <QueueNotices hide-login />
    <div v-if="lost" class="banner bad alert">
      <b>{{ lost }}</b>
      <div class="small" style="margin: 4px 0 8px">这个任务包已不能再录音和上传。</div>
      <button class="btn primary block" @click="router.replace('/w')">返回首页</button>
    </div>
    <p v-else-if="loadError" class="banner bad">{{ loadError }} <button class="link" @click="load">重试</button></p>
    <p v-if="refreshError && !lost" class="banner warn small">{{ refreshError }}</p>
    <p v-if="take.offlineReady.value === false" class="banner warn small">离线处理模块没加载成功，断网时可能录不了，请在有网时刷新页面。</p>

    <template v-if="pkg">
      <div class="card">
        <div class="row between">
          <b>{{ pkg.city || pkg.province }} · {{ pkg.county }} · {{ pkgName(pkg) }}</b>
          <span class="small">{{ counts.done + counts.pending }}/{{ items.length }}</span>
        </div>
        <div class="row between small" style="margin-top: 4px">
          <span class="muted">{{ pkg.batchName }}</span>
          <span v-if="pkg.status === 'claimed' && !pkg.deadlineAt" class="warn">审核退回，只需重录标出的句子，不限时</span>
          <span v-else-if="pkg.status === 'claimed'" :class="leftUrgent(pkg.deadlineAt, now) ? 'bad' : 'muted'">剩 {{ fmtLeft(pkg.deadlineAt, now) }}，超时自动释放</span>
        </div>
        <p v-if="pkg.reviewNote" class="note small">审核退回：{{ pkg.reviewNote }}</p>
        <div class="progress" style="margin: 8px 0"><div :style="{ width: `${((counts.done + counts.pending) / Math.max(1, items.length)) * 100}%` }" /></div>
        <div class="chips">
          <button v-for="(it, i) in items" :key="it.sentenceId" class="chip" :class="[stateOf(it), { cur: i === cur }]" @click="go(i)">{{ i + 1 }}</button>
        </div>
        <div class="legend small muted"><span class="d done" />已录 <span class="d forced" />强制提交 <span class="d pending" />待上传 <span class="d todo" />未录</div>
      </div>

      <p v-if="pkg.status !== 'claimed'" class="banner ok">{{ pkg.status === 'approved' ? '这个任务包已审核通过，时长已计入。' : '已提交，等待管理员审核。' }}</p>
      <template v-if="item && pkg.status === 'claimed'">
        <div class="card sentence">
          <div class="row between small muted">
            <span>第 {{ cur + 1 }} 句 <span v-if="item.category !== 'normal'" class="tag blue">{{ CATEGORY_LABEL[item.category] }}</span><span v-if="item.refSec" class="ref" title="甲方给的预估时长，正常语速读完大约这么久"><Icon name="clock" /> 参考 {{ item.refSec }} 秒</span></span>
            <span v-if="stateOf(item) !== 'todo'" class="tag" :class="stateOf(item) === 'forced' ? 'warn' : 'ok'">{{ { done: '已录', forced: '已强制提交', pending: '待上传', todo: '' }[stateOf(item)] }}，可重录</span>
          </div>
          <p v-if="item.reviewTags" class="note small">退回原因：{{ [...item.reviewTags, pkg.reviewNote ?? ""].filter(Boolean).join(" · ") || "需要重录" }}</p>
          <p class="dialect">{{ item.textDialect }}</p>
          <p class="mandarin">普通话：{{ item.textMandarin }}</p>
        </div>

        <label class="card row noise">
          <input type="checkbox" :checked="noiseScene === '有噪音'" @change="noiseScene = ($event.target as HTMLInputElement).checked ? '有噪音' : '无'" />
          <span>有背景噪音<span class="muted small">（安静环境不用勾）</span></span>
        </label>

        <section class="recorder">
          <div class="status">
            <template v-if="take.phase.value === 'arming'"><span class="dot amber" />准备，先别说话…</template>
            <template v-else-if="take.phase.value === 'speaking'"><span class="dot red" />请说话 · {{ take.speakSec.value.toFixed(1) }}s</template>
            <template v-else-if="take.phase.value === 'finishing'"><span class="dot amber" />收尾中，请保持安静…</template>
            <template v-else-if="take.phase.value === 'processing'">正在检测…</template>
            <template v-else-if="take.phase.value === 'opening'">麦克风准备中…</template>
          </div>
          <p v-for="(r, i) in take.liveInterrupts.value" :key="i" class="warn small">⚠ {{ r }}</p>
          <button class="main-btn" :class="{ stop: take.phase.value === 'speaking', small: take.phase.value === 'review' }" :disabled="take.busy.value || (locked && take.phase.value !== 'speaking')" @click="onMain">{{ buttonText }}</button>
          <p v-if="take.error.value" class="error">{{ take.error.value }}</p>
        </section>

        <div v-if="take.phase.value === 'review' && take.result.value" class="card">
          <div class="verdict" :class="take.passed.value ? 'ok' : 'bad'">
            {{ take.passed.value ? '✓ 机检通过' : '✗ 机检没通过' }}
            <span class="muted small">有效 {{ take.result.value.final.voiceSec.toFixed(1) }} 秒</span>
          </div>
          <ul v-if="take.issues.value.length" class="issues">
            <li v-for="i in take.issues.value" :key="i.code" :class="i.level === 'block' ? 'bad' : 'warn'">{{ i.message }}</li>
          </ul>
          <audio :src="take.audioSrc.value" controls preload="auto" />
          <p v-if="saveError" class="banner bad" style="margin: 10px 0 0">{{ saveError }}</p>
          <button v-if="take.passed.value" class="btn primary block lg" style="margin-top: 10px" :disabled="saving || locked" @click="submitTake(false)">{{ saving ? '保存中…' : '提交，下一句' }}</button>
          <p v-else-if="unforceable" class="small bad" style="margin: 10px 0 0">这条{{ unforceable.code === 'interrupted' ? '录音被中断' : '没有录到有效声音' }}，不能提交，请点上面的“重录”。</p>
          <template v-else>
            <p class="small muted" style="margin: 10px 0 6px">建议点上面的“重录”。确实没法录得更好时，可以强制提交：</p>
            <button class="btn warn-btn block" :disabled="saving || locked" @click="submitTake(true)">强制提交（会被标记）</button>
          </template>
        </div>
      </template>

      <div v-if="pkg.status === 'claimed' && !locked" class="card">
        <template v-if="counts.todo === 0">
          <p v-if="counts.pending" class="warn small">全部录完了，还有 {{ counts.pending }} 条在上传，传完才能提交任务包。</p>
          <button class="btn primary block lg" :disabled="counts.pending > 0" @click="submitPackage">提交任务包</button>
        </template>
        <p v-else class="small muted">还有 {{ counts.todo }} 句没录。全部录完后提交任务包。</p>
        <button v-if="pkg.status === 'claimed' && !pkg.returnedCount" class="btn sm" style="margin-top: 8px" @click="release">放弃这个任务包</button>
        <p v-if="msg" class="error small">{{ msg }}</p>
      </div>
    </template>

    <div v-if="loginOpen" class="modal-mask">
      <form class="modal login-dlg" @submit.prevent="doLogin">
        <div class="modal-head">登录已过期，请重新登录</div>
        <div class="modal-body">
          <p class="small muted" style="margin: 0 0 10px">在本页登录，不会离开录音页面，录音不会丢。请用原来的账号登录。</p>
          <label class="field">用户名<input v-model="loginName" autocomplete="username" autocapitalize="off" required /></label>
          <label class="field">密码<input v-model="loginPwd" type="password" autocomplete="current-password" required /></label>
          <p v-if="loginError" class="error small">{{ loginError }}</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" @click="loginOpen = false">稍后</button>
          <button class="btn primary" :disabled="loginBusy">{{ loginBusy ? '登录中…' : '登录' }}</button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.ref { display: inline-flex; align-items: center; gap: 3px; margin-left: 8px; color: var(--accent); }
.ref :deep(svg) { width: 13px; height: 13px; }
.chips { display: grid; grid-template-columns: repeat(10, 1fr); gap: 4px; max-height: 128px; overflow-y: auto; }
.chip { height: 26px; border-radius: 4px; border: 1px solid var(--line); background: #fff; font-size: 12px; color: var(--muted); padding: 0; }
.chip.done { background: var(--green-weak); border-color: #bbf7d0; color: var(--green); }
.chip.forced { background: var(--amber-weak); border-color: #fde68a; color: var(--amber); }
.chip.pending { background: var(--accent-weak); border-color: #bfdbfe; color: var(--accent); }
.chip.cur { outline: 2px solid var(--accent); outline-offset: 1px; font-weight: 700; color: var(--ink); }
.legend { margin-top: 8px; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.legend .d { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-left: 8px; border: 1px solid var(--line); }
.legend .d:first-child { margin-left: 0; }
.legend .d.done { background: var(--green-weak); }
.legend .d.forced { background: var(--amber-weak); }
.legend .d.pending { background: var(--accent-weak); }
.sentence .dialect { font-size: 20px; line-height: 1.7; margin: 8px 0 4px; color: var(--ink); }
.sentence .mandarin { font-size: 14px; color: var(--muted); margin: 0; }
.noise { gap: 10px; font-size: 15px; }
.noise input { width: 20px; height: 20px; }
.recorder { text-align: center; padding: 4px; }
.status { font-size: 16px; min-height: 24px; display: flex; align-items: center; justify-content: center; gap: 8px; }
.dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.dot.red { background: var(--red); animation: blink 1s infinite; }
.dot.amber { background: var(--amber); }
@keyframes blink { 50% { opacity: .3; } }
.note { margin: 8px 0 0; padding: 6px 10px; background: var(--amber-weak); border-radius: 6px; color: #92400e; }
.warn-btn { background: var(--amber); border-color: var(--amber); color: #fff; }
.main-btn { width: 150px; height: 150px; border-radius: 50%; border: 0; background: var(--accent); color: #fff; font-size: 19px; font-weight: 600; margin: 6px auto; box-shadow: 0 6px 18px rgba(59, 130, 246, .3); }
.main-btn.stop { background: var(--red); }
.main-btn.small { width: 88px; height: 88px; font-size: 15px; background: #fff; color: var(--accent); border: 2px solid var(--accent); box-shadow: none; }
.main-btn:disabled { background: #9ca3af; color: #fff; box-shadow: none; border: 0; }
.verdict { font-size: 17px; font-weight: 700; margin-bottom: 6px; }
.issues { list-style: none; padding: 0; margin: 0 0 8px; font-size: 14px; }
audio { width: 100%; margin: 4px 0; }
.back { display: inline-flex; align-items: center; gap: 2px; }
.alert { font-size: 14px; border: 1px solid #fca5a5; }
.link { background: none; border: 0; color: var(--accent); padding: 0; font-size: 13px; }
.login-dlg { width: min(380px, 100%); }
</style>
