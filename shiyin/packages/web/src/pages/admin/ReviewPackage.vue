<script setup lang="ts">
/**
 * 整页审核一个任务包：逐句试听（倍速）、核对并修改“正确方言文本”（失焦或 Ctrl+Enter 保存）、看正字提示；
 * 勾选需重录的句子并选问题标签后打回；待审核的可以通过、作废。右侧是本包区县的正字表，点一条插入到当前输入框。
 * 键盘：J / K 下一句 / 上一句，空格播放 / 暂停当前句（焦点在输入框里时不拦截）。
 */
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { diffText, lintTranscript, MIN_TEXT_ACCURACY, REVIEW_TAGS, textAccuracy, type TextIssue } from '@shiyin/shared';
import { ApiError, get, patch, post, recordingAudioUrl } from '../../lib/api';
import { toast } from '../../lib/toast';
import { errMsg } from '../../lib/admin/run';
import { CLAIM_OUTCOME, fmtDateTime, fmtHours, PACKAGE_STATUS, pkgName } from '../../lib/types';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';
import { approvePackages, LowAccuracyError, lowAccuracyMessage } from '../../lib/admin/approve';
import { isReturning, toastReturned, undoReturn, undoReturnInfo, undoReturnMessage, type UndoReturnInfo } from '../../lib/admin/undoReturn';
import { auth } from '../../lib/auth';

interface Pkg {
  id: number; seq: number; name: string | null; size: number; status: string; batchId: number; batchName: string; regionId: number;
  province: string; city: string; county: string; dialect: string; workerId: number | null; workerName: string | null; workerActive: boolean | null;
  claimedAt: string | null; deadlineAt: string | null; submittedAt: string | null; reviewedAt: string | null; reviewNote: string | null;
  returnedCount: number; reviewerId: number | null; reviewerName: string | null;
}
interface Hint { entryId: number; mandarin: string; word: string; phonetic: string; note: string; used: boolean }
interface Item {
  id: number; seq: number; textDialect: string; textMandarin: string; status: string; refSec: number | null; rawTranscript: string;
  recordingId: string | null; recordingStatus: string | null; transcript: string | null; durationSec: number | null; voiceSec: number | null;
  forced: boolean | null; noiseScene: string | null; recordedAt: string | null; issues: Array<{ code: string; level: string; message: string }> | null;
  transcriptEdited: boolean; transcriptEditedAt: string | null; transcriptEditorName: string | null; reviewTags: string[] | null;
  exported: boolean; attempts: number; hints: Hint[];
  /** 这句在本包被退回过几次、最近一次退回的问题标签 */
  rejectedTimes: number; lastRejectTags: string[];
  /** 最近一次退回之后重新录的 */
  redone: boolean;
}
interface Claim { id: number; claimedAt: string; endedAt: string | null; outcome: string | null; workerName: string; recordings: number }
interface Entry { id: number; dialect: string; conceptNo: number | null; phonetic: string; word: string; mandarin: string; note: string }
type Detail = { package: Pkg; items: Item[]; claims: Claim[]; exported: number };

const route = useRoute();
const router = useRouter();
const pid = computed(() => Number(route.params.pid));

const pkg = ref<Pkg | null>(null);
const items = ref<Item[]>([]);
const claims = ref<Claim[]>([]);
const exported = ref(0);
const error = ref('');
const busy = ref(false);
/** 需重录的句子和每句的问题标签 */
const marked = ref(new Set<number>());
const tags = reactive<Record<number, string[]>>({});
const note = ref('');
/** 输入框里的方言文本（还没保存的草稿） */
const drafts = reactive<Record<number, string>>({});
const saving = reactive<Record<number, boolean>>({});
/** 当前句（J/K 切换、空格播放的对象） */
const cur = ref(0);
/** 审核通过后，下一个待审核的包 */
const nextId = ref<number | null>(null);

/**
 * 退回后再提交的包：默认只看“退回后重录”的句子（和还没重录的退回句），其余之前已审过的先收起来；可切换看全部。
 * 键盘 J/K、当前句都按当前显示的列表走。
 */
const onlyRedo = ref(true);
const redoItems = computed(() => items.value.filter((i) => i.redone || (!i.recordingId && i.rejectedTimes > 0)));
const redoMode = computed(() => !!pkg.value?.returnedCount && redoItems.value.length > 0);
const visible = computed(() => (redoMode.value && onlyRedo.value ? redoItems.value : items.value));
function setOnlyRedo(v: boolean) {
  onlyRedo.value = v;
  cur.value = 0;
}
const canEditText = (it: Item) => !!it.recordingId && (it.recordingStatus === 'pending_review' || it.recordingStatus === 'approved');
const reviewable = computed(() => pkg.value?.status === 'submitted' || pkg.value?.status === 'approved');
/** 打回重录中的包：能不能撤销打回（误触时恢复） */
const undo = ref<UndoReturnInfo | null>(null);

async function load(keepState = false) {
  error.value = '';
  try {
    const d = await get<Detail>(`/api/review/packages/${pid.value}`);
    pkg.value = d.package;
    items.value = d.items;
    claims.value = d.claims;
    exported.value = d.exported;
    undo.value = isReturning(d.package) ? await undoReturnInfo(pid.value).catch(() => null) : null;
    // 通知菜单刷新待审数（通过、打回、作废后都会重新加载）
    window.dispatchEvent(new Event('sy:review-changed'));
    for (const it of d.items) if (!keepState || drafts[it.id] === undefined) drafts[it.id] = it.transcript ?? it.rawTranscript;
    if (!keepState) {
      draftReady = false;
      clearTimeout(draftTimer);
      marked.value = new Set();
      for (const k of Object.keys(tags)) delete tags[Number(k)];
      note.value = '';
      listened.value = new Set();
      cur.value = 0;
      await loadDraft();
    }
  } catch (err) {
    error.value = errMsg(err);
  }
}

/** 保存方言文本后重新取一次详情，只更新正字提示（不动输入框草稿和勾选） */
async function refreshHints() {
  try {
    const d = await get<Detail>(`/api/review/packages/${pid.value}`);
    const byId = new Map(d.items.map((x) => [x.id, x]));
    for (const it of items.value) {
      const n = byId.get(it.id);
      if (n) it.hints = n.hints;
    }
  } catch {
    /* 提示刷新失败不影响 */
  }
}

// ---------- 方言文本 ----------
/** 全包方言文本正确率（按输入框里的当前文本实时算，标点不计；低于 95% 通过时会再确认） */
const textStat = computed(() => {
  let chars = 0;
  let errors = 0;
  for (const it of items.value) {
    if (!it.recordingId) continue;
    const d = diffText(it.rawTranscript, drafts[it.id] ?? it.transcript ?? it.rawTranscript);
    chars += d.chars;
    errors += d.errors;
  }
  return { chars, errors, acc: textAccuracy(chars, errors), low: textAccuracy(chars, errors) < MIN_TEXT_ACCURACY };
});
const lintOf = (it: Item): TextIssue[] => lintTranscript(drafts[it.id] ?? '');
const dirty = (it: Item) => canEditText(it) && (drafts[it.id] ?? '').trim() !== (it.transcript ?? '');

async function saveText(it: Item, body: { transcript?: string; revert?: boolean }) {
  if (!it.recordingId || saving[it.id]) return;
  saving[it.id] = true;
  try {
    const r = await patch<{ transcript: string; edited: boolean; editedAt: string | null; editorName: string | null; issues: TextIssue[] }>(
      `/api/review/recordings/${it.recordingId}`, body);
    it.transcript = r.transcript;
    it.transcriptEdited = r.edited;
    it.transcriptEditedAt = r.editedAt;
    it.transcriptEditorName = r.editorName;
    drafts[it.id] = r.transcript;
    toast(body.revert ? `第 ${it.seq} 句已还原成甲方原文` : `第 ${it.seq} 句方言文本已保存${r.issues.some((i) => i.level === 'error') ? '（还有不规范的地方）' : ''}`,
      r.issues.some((i) => i.level === 'error') ? 'info' : 'ok');
    void refreshHints();
  } catch (err) {
    toast(`保存失败：${errMsg(err)}`, 'bad');
  } finally {
    saving[it.id] = false;
  }
}
function commit(it: Item) {
  if (!dirty(it)) return;
  const text = (drafts[it.id] ?? '').trim();
  if (!text) {
    toast('方言文本不能为空，已恢复', 'bad');
    drafts[it.id] = it.transcript ?? it.rawTranscript;
    return;
  }
  void saveText(it, { transcript: text });
}
const revert = (it: Item) => saveText(it, { revert: true });

/** 最近聚焦的输入框和光标位置：右侧正字表点一条时插到这里 */
const lastFocus = ref<{ id: number; start: number; end: number } | null>(null);
const textareas: Record<number, HTMLTextAreaElement> = {};
function rememberCaret(it: Item, e: Event) {
  const el = e.target as HTMLTextAreaElement;
  lastFocus.value = { id: it.id, start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 };
}
function onFocus(it: Item, idx: number, e: Event) {
  cur.value = idx;
  rememberCaret(it, e);
}
function onTextKey(it: Item, e: KeyboardEvent) {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    commit(it);
  }
}
async function insertWord(word: string) {
  const f = lastFocus.value;
  const it = f ? items.value.find((x) => x.id === f.id) : null;
  if (!f || !it || !canEditText(it)) return toast('先点一下要插入的“正确方言文本”输入框', 'info');
  const v = drafts[it.id] ?? '';
  const start = Math.min(f.start, v.length);
  const end = Math.min(Math.max(f.end, start), v.length);
  drafts[it.id] = v.slice(0, start) + word + v.slice(end);
  const pos = start + word.length;
  lastFocus.value = { id: it.id, start: pos, end: pos };
  await nextTick();
  const el = textareas[it.id];
  if (el) {
    el.focus();
    el.setSelectionRange(pos, pos);
  }
}

// ---------- 播放 ----------
const SPEEDS = [0.75, 1, 1.25, 1.5];
const speed = ref(1);
const audios: Record<number, HTMLAudioElement> = {};
function setAudio(id: number, el: unknown) {
  if (el) {
    audios[id] = el as HTMLAudioElement;
    audios[id].playbackRate = speed.value;
  } else delete audios[id];
}
watch(speed, (v) => { for (const a of Object.values(audios)) a.playbackRate = v; });
function onPlay(id: number, idx: number) {
  cur.value = idx;
  if (!listened.value.has(id)) listened.value = new Set(listened.value).add(id);
  for (const [k, a] of Object.entries(audios)) if (Number(k) !== id && !a.paused) a.pause();
  // 换了音源后 playbackRate 会被重置，播放时再设一次
  if (audios[id]) audios[id].playbackRate = speed.value;
}
function togglePlay() {
  const it = visible.value[cur.value];
  const a = it ? audios[it.id] : null;
  if (!a) return;
  if (a.paused) void a.play().catch(() => {});
  else a.pause();
}

// ---------- 键盘 ----------
const cards: Record<number, HTMLElement> = {};
function go(idx: number, smooth = true) {
  if (!visible.value.length) return;
  cur.value = Math.max(0, Math.min(visible.value.length - 1, idx));
  const el = cards[visible.value[cur.value].id];
  if (el) {
    el.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    el.focus({ preventScroll: true });
  }
}
function onKey(e: KeyboardEvent) {
  if (ask.value || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  if (e.key === 'j' || e.key === 'J') {
    e.preventDefault();
    go(cur.value + 1);
  } else if (e.key === 'k' || e.key === 'K') {
    e.preventDefault();
    go(cur.value - 1);
  } else if (e.key === ' ') {
    // 焦点在按钮上时空格本来会“点击”它，这里统一当作播放 / 暂停
    e.preventDefault();
    togglePlay();
  }
}
onMounted(() => window.addEventListener('keydown', onKey));
onUnmounted(() => window.removeEventListener('keydown', onKey));

// ---------- 审核进度：自动存到服务器，退出再进来接着审 ----------
type Draft = { marked: number[]; tags: Record<string, string[]>; note: string; listened: number[]; curId: number | null };
/** 播放过的句子（卡片上标“已听”） */
const listened = ref(new Set<number>());
/** 打开时取回了上次的进度：顶部提示一次 */
const restored = ref<{ marked: number; listened: number; by: string | null; at: string } | null>(null);
/** 取回进度之前不保存，免得空白把进度覆盖掉 */
let draftReady = false;
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let draftDirty = false;
const draftBody = (): Draft => ({
  marked: [...marked.value],
  tags: Object.fromEntries([...marked.value].map((id) => [id, tags[id] ?? []])),
  note: note.value,
  listened: [...listened.value],
  curId: visible.value[cur.value]?.id ?? null,
});
async function loadDraft() {
  restored.value = null;
  try {
    const d = await get<{ data: Draft; byName: string | null; updatedAt: string } | null>(`/api/review/packages/${pid.value}/draft`);
    if (d) {
      const ids = new Set(items.value.map((i) => i.id));
      marked.value = new Set(d.data.marked.filter((id) => ids.has(id)));
      for (const id of marked.value) tags[id] = d.data.tags[id] ?? [];
      note.value = d.data.note ?? '';
      listened.value = new Set(d.data.listened.filter((id) => ids.has(id)));
      if (marked.value.size || listened.value.size || note.value) {
        restored.value = { marked: marked.value.size, listened: listened.value.size, by: d.byName, at: d.updatedAt };
        const idx = d.data.curId == null ? -1 : visible.value.findIndex((i) => i.id === d.data.curId);
        if (idx >= 0) {
          // 等卡片都画出来再直接跳过去（平滑滚动会被后续排版打断）
          await nextTick();
          requestAnimationFrame(() => go(idx, false));
        }
      }
    }
  } catch {
    // 取不到进度不影响审核
  }
  await nextTick();
  draftReady = true;
}
function saveDraftSoon() {
  if (!draftReady || !reviewable.value) return;
  draftDirty = true;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveDraft(pid.value), 800);
}
/** keepalive：关页面、换包时请求也能发出去 */
function saveDraft(id: number) {
  clearTimeout(draftTimer);
  if (!draftDirty) return;
  draftDirty = false;
  void fetch(`/api/review/packages/${id}/draft`, {
    method: 'POST', keepalive: true, headers: { 'content-type': 'application/json', 'x-shiyin': '1' }, body: JSON.stringify(draftBody()),
  }).catch(() => {});
}
watch([marked, note, listened, cur], saveDraftSoon);
watch(tags, saveDraftSoon, { deep: true });
function clearDraft() {
  marked.value = new Set();
  for (const k of Object.keys(tags)) delete tags[Number(k)];
  note.value = '';
  listened.value = new Set();
  restored.value = null;
}

// ---------- 勾选需重录 ----------
function toggleMark(it: Item) {
  const s = new Set(marked.value);
  if (s.has(it.id)) {
    s.delete(it.id);
    delete tags[it.id];
  } else {
    s.add(it.id);
    tags[it.id] = tags[it.id] ?? [];
  }
  marked.value = s;
}
function toggleTag(it: Item, t: string) {
  const cur0 = tags[it.id] ?? [];
  tags[it.id] = cur0.includes(t) ? cur0.filter((x) => x !== t) : [...cur0, t];
}

// ---------- 右侧正字表 ----------
const q = ref('');
const entries = ref<Entry[]>([]);
const entriesLoading = ref(false);
let qTimer: ReturnType<typeof setTimeout> | undefined;
async function loadEntries() {
  entriesLoading.value = true;
  try {
    entries.value = await get<Entry[]>(`/api/review/packages/${pid.value}/orthography${q.value.trim() ? `?q=${encodeURIComponent(q.value.trim())}` : ''}`);
  } catch (err) {
    toast(`正字表加载失败：${errMsg(err)}`, 'bad');
  } finally {
    entriesLoading.value = false;
  }
}
watch(q, () => {
  clearTimeout(qTimer);
  qTimer = setTimeout(loadEntries, 250);
});

// ---------- 通过 / 打回 / 作废 ----------
interface Ask { title: string; message?: string; okText?: string; danger?: boolean; withNote?: boolean; run: () => Promise<unknown> }
const ask = ref<Ask | null>(null);
async function runAsk() {
  const a = ask.value;
  if (!a || busy.value) return;
  busy.value = true;
  try {
    await a.run();
    // run 里可能换成了下一个确认框（比如“已导出”二次确认），那就别关
    if (ask.value === a) ask.value = null;
  } catch (err) {
    toast(errMsg(err), 'bad');
  } finally {
    busy.value = false;
  }
}

/** 有没保存的文本先存掉，免得操作后重新加载把草稿冲掉 */
async function flushDrafts() {
  for (const it of items.value) if (dirty(it) && (drafts[it.id] ?? '').trim()) await saveText(it, { transcript: drafts[it.id].trim() });
}

async function findNext() {
  try {
    const l = await get<{ items: Array<{ id: number; returnedCount: number; reviewerId: number | null; reviewing?: Array<{ mine: boolean }> }> }>(`/api/review/packages?status=submitted&size=50`);
    // 优先：我打回过、兼职重录交回的包 → 没人负责也没人在审的 → 没人在审的 → 其它
    const me = auth.user?.id;
    const cand = l.items.filter((p) => p.id !== pid.value);
    const free = (p: (typeof cand)[number]) => !p.reviewing?.some((v) => !v.mine);
    const owner = (p: (typeof cand)[number]) => (p.returnedCount > 0 ? p.reviewerId : null);
    nextId.value = (cand.find((p) => owner(p) === me && free(p)) ?? cand.find((p) => !owner(p) && free(p)) ?? cand.find(free) ?? cand[0])?.id ?? null;
  } catch {
    nextId.value = null;
  }
}

function approve(force = false, lowMsg = '') {
  ask.value = {
    title: force ? '方言文本正确率不达标，仍然通过？' : '审核通过这个任务包？',
    message: force ? lowMsg : `${pkg.value?.workerName ?? ''} 的 ${items.value.filter((i) => i.recordingId).length} 条录音计入实际时长。`,
    okText: force ? '仍然通过' : '通过', danger: force,
    run: async () => {
      await flushDrafts();
      try {
        await approvePackages('/api/review/packages/approve', [pid.value], force);
      } catch (err) {
        if (err instanceof LowAccuracyError) return approve(true, lowAccuracyMessage(err, () => '本包'));
        throw err;
      }
      toast('已审核通过，时长已计入兼职');
      await load();
      await findNext();
    },
  };
}

async function doReturn(force: boolean) {
  const sentenceIds = [...marked.value];
  const body = {
    sentenceIds, note: note.value.trim(), force,
    tags: Object.fromEntries(sentenceIds.map((id) => [id, tags[id] ?? []])),
  };
  try {
    const r = await post<{ rejected: number }>(`/api/review/packages/${pid.value}/return`, body);
    toastReturned(`已打回给 ${pkg.value?.workerName ?? '兼职'}${r.rejected ? `，${r.rejected} 句需要重录` : ''}`, pid.value, () => load());
    await load();
  } catch (err) {
    if (!force && err instanceof ApiError && err.status === 409 && err.code === 'exported') {
      const n = (err.body as { exported?: number })?.exported ?? 0;
      ask.value = {
        title: '这个包已经导出过，确定打回？', message: `已导出 ${n} 条，重录后需重新导出，旧交付需要对应作废。`, okText: '仍然打回', danger: true,
        run: () => doReturn(true),
      };
      return;
    }
    throw err;
  }
}
function giveBack() {
  ask.value = {
    title: `打回给 ${pkg.value?.workerName ?? '兼职'} 重录？`,
    message: `${marked.value.size ? `所选 ${marked.value.size} 句需要重录` : '没有勾选句子，只退回让兼职看备注'}；${pkg.value?.status === 'approved' ? '其余句子回到待审核，重新提交后再审；' : ''}不限时，等兼职重录。点错了可以“撤销打回”。`,
    okText: '打回', withNote: true,
    run: async () => {
      if (!marked.value.size && !note.value.trim()) throw new Error('请勾选要重录的句子，或写明退回原因');
      await flushDrafts();
      await doReturn(false);
    },
  };
}
function undoPkg() {
  const i = undo.value;
  if (!i?.ok) return;
  ask.value = {
    title: '撤销这次打回？', message: undoReturnMessage(i, pkg.value?.workerName), okText: '撤销打回',
    run: async () => {
      await undoReturn(pid.value);
      await load();
    },
  };
}
/** 重新委派（只管理员，录制中的包）：作废当前兼职在这个包里的录音，任务包重新发布给别人领 */
const isAdmin = computed(() => auth.user?.role === 'admin');
function reassign() {
  const p = pkg.value;
  if (!p) return;
  const n = totals.value.recorded;
  ask.value = {
    title: `重新委派：把这个任务包从 ${p.workerName ?? '兼职'} 手里收回？`,
    message: `${p.workerName ?? '兼职'} 在这个包里已录的 ${n} 句（${fmtHours(totals.value.duration)}）将全部作废，不计时长（后台“语音明细”里仍能查看）；任务包重新发布，所有兼职都可以领取。\n此操作不能撤销。`,
    okText: n ? `作废 ${n} 句录音并重新委派` : '重新委派', danger: true,
    run: async () => {
      await post(`/api/batches/packages/${pid.value}/reclaim`);
      toast('已重新委派：录音已作废，任务包已重新发布');
      await load();
    },
  };
}
function voidPkg() {
  ask.value = {
    title: '作废这个任务包？', message: '包里的录音全部作废、不计时长，任务包重新开放给其他人领取。', okText: '作废重发', danger: true,
    run: async () => {
      await post(`/api/review/packages/${pid.value}/void`);
      toast('已作废，任务包重新开放');
      await router.push('/admin/review');
    },
  };
}

const totals = computed(() => ({
  recorded: items.value.filter((i) => i.recordingId).length,
  duration: items.value.reduce((a, i) => a + (i.durationSec ?? 0), 0),
  forced: items.value.filter((i) => i.forced).length,
  edited: items.value.filter((i) => i.transcriptEdited).length,
}));

watch(pid, () => {
  nextId.value = null;
  void load();
  void loadEntries();
});
onMounted(() => {
  void load();
  void loadEntries();
});

/**
 * 审核中标记：打开后每 20 秒告诉服务器“我在审核这个包”，列表里别人能看到；离开页面 / 换包时告诉服务器离开。
 * 别人也开着这个包时，顶部提示，避免重复审核。
 */
const othersReviewing = ref<Array<{ name: string; since: string }>>([]);
async function heartbeat() {
  if (document.visibilityState !== 'visible') return;
  try {
    othersReviewing.value = (await post<{ others: Array<{ name: string; since: string }> }>(`/api/review/packages/${pid.value}/presence`, {})).others;
  } catch {
    // 心跳失败不影响审核
  }
}
function leave(id: number) {
  // keepalive：关页面时请求也能发出去
  void fetch(`/api/review/packages/${id}/presence`, { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json', 'x-shiyin': '1' }, body: '{"leave":true}' }).catch(() => {});
}
const hbTimer = window.setInterval(heartbeat, 20_000);
onMounted(() => void heartbeat());
watch(pid, (now, before) => {
  if (before) {
    saveDraft(before);
    leave(before);
  }
  othersReviewing.value = [];
  void heartbeat();
});
const onVisible = () => void heartbeat();
const onPageHide = () => {
  saveDraft(pid.value);
  leave(pid.value);
};
document.addEventListener('visibilitychange', onVisible);
window.addEventListener('pagehide', onPageHide);
onUnmounted(() => {
  window.clearInterval(hbTimer);
  document.removeEventListener('visibilitychange', onVisible);
  window.removeEventListener('pagehide', onPageHide);
  saveDraft(pid.value);
  leave(pid.value);
});
</script>

<template>
  <div class="rp">
    <div class="head panel">
      <div class="head-main">
        <RouterLink class="btn sm" to="/admin/review"><Icon name="back" /> 返回列表</RouterLink>
        <template v-if="pkg">
          <h1>{{ pkg.city || pkg.province }} · {{ pkg.county }} · {{ pkgName(pkg) }}</h1>
          <span class="tag" :class="PACKAGE_STATUS[pkg.status]?.tone">{{ PACKAGE_STATUS[pkg.status]?.label ?? pkg.status }}</span>
        </template>
        <span class="grow" />
        <template v-if="pkg">
          <button v-if="pkg.status === 'submitted'" class="btn primary" :disabled="busy" @click="approve()"><Icon name="check" /> 通过</button>
          <button v-if="reviewable" class="btn" :disabled="busy" @click="giveBack">打回{{ marked.size ? `所选（${marked.size} 句）` : '' }}</button>
          <button v-if="pkg.status === 'submitted'" class="btn danger" :disabled="busy" @click="voidPkg">作废</button>
          <button v-if="isAdmin && pkg.status === 'claimed'" class="btn danger" :disabled="busy" title="作废当前兼职的录音，任务包重新发布给别人领" @click="reassign">重新委派</button>
          <button v-if="undo" class="btn" :disabled="busy || !undo.ok" :title="undo.ok ? '审核点错了：恢复到打回前的状态' : undo.reason" @click="undoPkg">撤销打回</button>
          <span v-if="undo && !undo.ok" class="small muted">{{ undo.reason }}</span>
        </template>
      </div>
      <div v-if="pkg" class="meta">
        <div v-if="textStat.chars" :title="`审核后文本与甲方原文逐字比对（标点不计），低于 ${MIN_TEXT_ACCURACY * 100}% 通过时会提示`"><span>方言文本</span><b :class="{ bad: textStat.low }">{{ textStat.chars }} 字 · 错 {{ textStat.errors }} 字 · 正确率 {{ (textStat.acc * 100).toFixed(1) }}%</b></div>
        <div><span>批次</span>{{ pkg.batchName }}</div>
        <div><span>区县</span>{{ pkg.province }}{{ pkg.city }}{{ pkg.county }}<template v-if="pkg.dialect"> · {{ pkg.dialect }}</template></div>
        <div><span>兼职</span>{{ pkg.workerName ?? '—' }}<b v-if="pkg.workerActive === false" class="bad">（已停用）</b></div>
        <div><span>提交</span>{{ fmtDateTime(pkg.submittedAt) }}</div>
        <div v-if="pkg.reviewedAt"><span>{{ pkg.status === 'approved' ? '通过' : '上次打回' }}</span>{{ fmtDateTime(pkg.reviewedAt) }} {{ pkg.reviewerName }}</div>
        <div><span>退回</span>{{ pkg.returnedCount }} 次<template v-if="redoMode"> · 退回后重录 <b>{{ items.filter((i) => i.redone).length }}</b> 句</template></div>
        <div><span>录音</span>{{ totals.recorded }}/{{ pkg.size }} 句 · {{ fmtHours(totals.duration) }}<template v-if="totals.forced"> · 强制提交 {{ totals.forced }}</template><template v-if="totals.edited"> · 改过文本 {{ totals.edited }}</template></div>
        <div v-if="exported" class="warn"><span>导出</span>已导出 {{ exported }} 条</div>
      </div>
      <p v-if="pkg?.reviewNote" class="small muted note-line">上次退回备注：{{ pkg.reviewNote }}</p>
      <p v-if="nextId && pkg?.status === 'approved'" class="banner ok row between next">
        <span>已审核通过</span>
        <RouterLink class="btn sm primary" :to="`/admin/review/${nextId}`">审核下一个 →</RouterLink>
      </p>
    </div>
    <p v-if="pkg?.status === 'submitted' && pkg.returnedCount && pkg.reviewerId && pkg.reviewerId !== auth.user?.id" class="banner warn">这个包上次由 <b>{{ pkg.reviewerName }}</b> 打回（{{ fmtDateTime(pkg.reviewedAt) }}），兼职重录后交回。建议由 {{ pkg.reviewerName }} 复审，避免标准不一致；确认分工后再审。</p>
    <p v-if="othersReviewing.length && pkg?.status === 'submitted'" class="banner warn">{{ othersReviewing.map((o) => o.name).join('、') }} 也在审核这个包（{{ fmtDateTime(othersReviewing[0].since) }} 打开），请确认分工，避免重复审核。</p>
    <p v-if="error" class="banner bad">{{ error }}</p>
    <div v-if="restored" class="banner ok row between">
      <span>已接着上次的进度：{{ restored.marked }} 句标了需重录、听过 {{ restored.listened }} 句<template v-if="restored.by">（{{ restored.by }} {{ fmtDateTime(restored.at) }} 保存）</template>。审核进度会自动保存，退出再进来不会丢。</span>
      <span class="row"><button class="btn sm" @click="clearDraft">清空重来</button><button class="btn sm" @click="restored = null">知道了</button></span>
    </div>

    <div class="body">
      <section class="cards">
        <div class="toolbar-line small muted">
          <span>倍速</span>
          <button v-for="sp in SPEEDS" :key="sp" class="btn sm" :class="{ primary: speed === sp }" @click="speed = sp">{{ sp }}×</button>
          <template v-if="redoMode">
            <span class="sep" />
            <button class="btn sm" :class="{ primary: onlyRedo }" title="最近一次退回之后重新录的句子（含还没重录的退回句）" @click="setOnlyRedo(true)">只看退回后重录 {{ redoItems.length }} 句</button>
            <button class="btn sm" :class="{ primary: !onlyRedo }" @click="setOnlyRedo(false)">全部 {{ items.length }} 句</button>
          </template>
          <span class="grow" />
          <span v-if="reviewable" class="small muted" title="审核进度（需重录标记、问题标签、备注、听过的句子）自动保存，退出再进来接着审">已听 {{ listened.size }} 句 · 进度自动保存</span>
          <span class="keys">J / K 上下句 · 空格 播放/暂停 · Ctrl+Enter 保存文本</span>
        </div>

        <article
          v-for="(it, idx) in visible" :key="it.id" :ref="(el) => { if (el) cards[it.id] = el as HTMLElement; else delete cards[it.id]; }"
          class="card s-card" :class="{ cur: idx === cur, marked: marked.has(it.id) }" tabindex="-1" @click="cur = idx"
        >
          <div class="s-head">
            <b class="seq">#{{ it.seq }}</b>
            <span v-if="listened.has(it.id)" class="tag" title="这句播放过">已听</span>
            <span v-if="!it.recordingId" class="tag">未录</span>
            <span v-if="it.redone" class="tag bad" title="最近一次退回之后重新录的">退回后重录</span>
            <span v-if="it.rejectedTimes" class="tag warn" :title="it.lastRejectTags.length ? `上次退回原因：${it.lastRejectTags.join('、')}` : ''">退回过 {{ it.rejectedTimes }} 次<template v-if="it.lastRejectTags.length">：{{ it.lastRejectTags.join('、') }}</template></span>
            <span v-if="it.forced" class="tag warn">强制提交</span>
            <span v-if="it.attempts > 1" class="tag">录了 {{ it.attempts }} 次</span>
            <span v-if="it.exported" class="tag blue">已导出</span>
            <span v-if="it.noiseScene === '有噪音'" class="tag">有噪音</span>
            <span v-if="it.durationSec" class="small muted">{{ it.durationSec.toFixed(1) }}s<template v-if="it.refSec"> / 参考 {{ it.refSec }}s</template></span>
            <span class="grow" />
            <label v-if="reviewable && it.recordingId" class="redo" @click.stop>
              <input type="checkbox" :checked="marked.has(it.id)" @change="toggleMark(it)" /> 需重录
            </label>
          </div>

          <audio
            v-if="it.recordingId" :ref="(el) => setAudio(it.id, el)" :src="recordingAudioUrl(it.recordingId)" controls preload="none" class="player"
            @play="onPlay(it.id, idx)"
          />

          <div class="texts">
            <div><span class="lbl">普通话</span>{{ it.textMandarin }}</div>
            <div><span class="lbl">甲方方言原文</span><span class="raw">{{ it.rawTranscript }}</span></div>
          </div>

          <div class="tx">
            <div class="row between">
              <span class="lbl">正确方言文本</span>
              <span v-if="it.transcriptEdited" class="small edited">
                已修改 · {{ it.transcriptEditorName ?? '' }} {{ fmtDateTime(it.transcriptEditedAt) }}
                <button class="link" :disabled="saving[it.id]" @click.stop="revert(it)">还原原文</button>
              </span>
            </div>
            <textarea
              :ref="(el) => { if (el) textareas[it.id] = el as HTMLTextAreaElement; else delete textareas[it.id]; }"
              v-model="drafts[it.id]" class="input" rows="2" :readonly="!canEditText(it)" :class="{ dirty: dirty(it) }"
              :placeholder="canEditText(it) ? '' : '没有有效录音，不能编辑'"
              @focus="onFocus(it, idx, $event)" @blur="rememberCaret(it, $event); commit(it)" @keyup="rememberCaret(it, $event)"
              @click="rememberCaret(it, $event)" @select="rememberCaret(it, $event)" @keydown="onTextKey(it, $event)"
            />
            <div v-if="saving[it.id]" class="small muted">保存中…</div>
            <div v-else-if="dirty(it)" class="small muted">未保存（失焦或 Ctrl+Enter 保存）</div>
            <ul v-if="canEditText(it) && lintOf(it).length" class="issues">
              <li v-for="(i, k) in lintOf(it)" :key="k" :class="i.level === 'error' ? 'bad' : 'warn'">{{ i.message }}</li>
            </ul>
          </div>

          <div v-if="it.hints?.length" class="hints">
            <span
              v-for="h in it.hints" :key="h.entryId" class="hint" :class="h.used ? 'used' : 'unused'"
              :title="h.note || (h.used ? '已按正字书写' : '正确方言文本里没用这个正字，请核对')"
            >
              <template v-if="h.used">✓ </template>普通话「{{ h.mandarin }}」→ 本地正字「{{ h.word }}」<template v-if="h.phonetic">〔{{ h.phonetic }}〕</template>
            </span>
          </div>

          <ul v-if="it.issues?.length" class="issues machine">
            <li v-for="i in it.issues" :key="i.code" :class="i.level === 'block' ? 'bad' : 'warn'">机检：{{ i.message }}</li>
          </ul>

          <div v-if="marked.has(it.id)" class="tags" @click.stop>
            <span class="small muted">问题标签</span>
            <button
              v-for="t in REVIEW_TAGS" :key="t" class="chip" :class="{ on: (tags[it.id] ?? []).includes(t) }" @click="toggleTag(it, t)"
            >{{ t }}</button>
          </div>
        </article>
        <p v-if="pkg && !items.length" class="empty">这个任务包里没有句子</p>

        <template v-if="claims.length">
          <h3 class="sub-title">领取记录</h3>
          <div class="table-wrap">
            <table class="grid">
              <thead><tr><th>兼职</th><th>领取</th><th>结束</th><th>结果</th><th>当时录的</th></tr></thead>
              <tbody>
                <tr v-for="c in claims" :key="c.id">
                  <td>{{ c.workerName }}</td>
                  <td class="small">{{ fmtDateTime(c.claimedAt) }}</td>
                  <td class="small">{{ c.endedAt ? fmtDateTime(c.endedAt) : '—' }}</td>
                  <td><span class="tag" :class="c.outcome === 'approved' ? 'ok' : c.outcome ? 'warn' : 'blue'">{{ c.outcome ? CLAIM_OUTCOME[c.outcome] : '进行中' }}</span></td>
                  <td>{{ c.recordings }} 条</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </section>

      <aside class="side panel">
        <div class="side-head">
          <b><Icon name="book" /> 正字表</b>
          <span v-if="pkg" class="small muted">{{ pkg.county }}</span>
        </div>
        <input v-model="q" class="input" placeholder="搜方言词、普通话、音标" />
        <p class="small muted tip">点一条，把方言词插到当前输入框的光标处</p>
        <div class="entries">
          <button v-for="e in entries" :key="e.id" class="entry" :title="e.note" @mousedown.prevent @click="insertWord(e.word)">
            <b>{{ e.word }}</b>
            <span class="muted">{{ e.mandarin }}</span>
            <span v-if="e.phonetic" class="small faint">〔{{ e.phonetic }}〕</span>
          </button>
          <p v-if="!entries.length && !entriesLoading" class="small muted empty-side">{{ q ? '没有匹配的条目' : '本区县还没有正字条目' }}</p>
        </div>
      </aside>
    </div>

    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="busy" @confirm="runAsk" @cancel="ask = null">
      <template v-if="ask.withNote">
        <textarea v-model="note" class="input" rows="3" maxlength="500" placeholder="退回备注（可选，兼职能看到）" />
        <p v-if="marked.size" class="small muted" style="margin: 6px 0 0">所选 {{ marked.size }} 句：{{ items.filter((i) => marked.has(i.id)).map((i) => `#${i.seq}`).join('、') }}</p>
      </template>
    </ConfirmDialog>
  </div>
</template>

<style scoped>
.head { padding: 12px 16px; position: sticky; top: 0; z-index: 5; }
.head-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.head-main h1 { font-size: 18px; font-weight: 600; margin: 0; }
.meta { display: flex; flex-wrap: wrap; gap: 4px 20px; font-size: 13px; margin-top: 10px; }
.meta span { color: var(--muted); margin-right: 6px; }
.note-line { margin: 6px 0 0; }
.next { margin: 8px 0 0; }
.body { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 16px; align-items: start; }
.toolbar-line { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
.keys { color: var(--faint); }
.s-card { outline: none; border-left: 3px solid transparent; }
.s-card.cur { border-left-color: var(--accent); box-shadow: 0 0 0 1px #bfdbfe, var(--shadow); }
.s-card.marked { background: #fffafa; border-left-color: var(--red); }
.s-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
.sep { width: 1px; height: 18px; background: var(--line, #ddd); margin: 0 4px; }
.seq { color: var(--muted); font-variant-numeric: tabular-nums; }
.redo { display: inline-flex; align-items: center; gap: 4px; font-size: 13px; color: var(--red); cursor: pointer; }
.player { width: 100%; height: 36px; margin-bottom: 8px; }
.texts { display: grid; gap: 4px; font-size: 14px; line-height: 1.6; margin-bottom: 8px; }
.lbl { display: inline-block; min-width: 84px; color: var(--muted); font-size: 12px; margin-right: 6px; }
.raw { color: var(--ink-2); }
.tx textarea { margin-top: 4px; resize: vertical; font-size: 15px; line-height: 1.5; }
.tx textarea[readonly] { background: #f9fafb; color: var(--muted); }
.tx textarea.dirty { border-color: var(--amber); }
.edited { color: var(--amber); }
.link { border: 0; background: none; color: var(--accent); font-size: 12px; padding: 0 0 0 6px; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
.issues { margin: 6px 0 0; padding-left: 18px; font-size: 12px; line-height: 1.6; }
.hints { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.hint { font-size: 12px; padding: 2px 8px; border-radius: 10px; line-height: 18px; }
.hint.unused { background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
.hint.used { background: var(--green-weak); color: var(--green); border: 1px solid #a7f3d0; }
.tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 10px; padding-top: 10px; border-top: 1px dashed #fecaca; }
.chip { border: 1px solid var(--line); background: #fff; border-radius: 14px; padding: 3px 10px; font-size: 12px; color: var(--ink-2); }
.chip.on { background: var(--red); border-color: var(--red); color: #fff; }
.sub-title { font-size: 14px; margin: 20px 0 8px; }
.side { position: sticky; top: 120px; max-height: calc(100vh - 140px); display: flex; flex-direction: column; padding: 12px; box-sizing: border-box; }
.side-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.side-head b { display: inline-flex; align-items: center; gap: 6px; }
.side .input { margin: 0; }
.tip { margin: 6px 0; }
.entries { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; min-height: 80px; }
.entry { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; text-align: left; border: 1px solid var(--line); background: #fff; border-radius: var(--radius); padding: 6px 8px; font-size: 13px; }
.entry:hover { border-color: var(--accent); background: var(--accent-weak); }
.faint { color: var(--faint); }
.empty-side { text-align: center; padding: 16px 0; }
@media (max-width: 1100px) {
  .body { grid-template-columns: minmax(0, 1fr); }
  .side { position: static; max-height: 420px; }
  .head { position: static; }
}
</style>
