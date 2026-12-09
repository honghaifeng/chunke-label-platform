<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { del, get, patch, post } from '../../lib/api';
import { useNow } from '../../lib/now';
import { toast } from '../../lib/toast';
import { BATCH_STATUS, fmtDateTime, fmtHours, fmtLeft, leftUrgent, PACKAGE_STATUS, pkgName, UNPUBLISHED } from '../../lib/types';
import { useClientPage } from '../../lib/admin/page';
import { usePoller } from '../../lib/admin/poll';
import { errMsg, run } from '../../lib/admin/run';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';
import PackageDrawer from '../../components/PackageDrawer.vue';
import SplitDialog from '../../components/SplitDialog.vue';
import OssUploadDialog from '../../components/OssUploadDialog.vue';
import Pager from '../../components/Pager.vue';
import { approvePackages, LowAccuracyError, lowAccuracyMessage } from '../../lib/admin/approve';
import TextAccuracy from '../../components/TextAccuracy.vue';

interface Batch { id: number; name: string; phase: string; status: 'draft' | 'published' | 'closed'; packageSize: number; createdAt: string }
interface Pkg {
  id: number; seq: number; name: string | null; published: boolean; size: number; status: 'open' | 'claimed' | 'submitted' | 'approved'; claimedAt: string | null; submittedAt: string | null;
  deadlineAt: string | null; reviewedAt: string | null; returnedCount: number; lostClaims: number;
  regionId: number; province: string; city: string; county: string; dialect: string;
  workerId: number | null; workerName: string | null; orgName: string | null; recorded: number; forced: number; durationSec: number;
  refSec: number; textChars: number; textErrors: number; textAccuracy: number | null;
}
interface Loose { id: number; seq: number; regionId: number; textDialect: string; textMandarin: string; province: string; city: string; county: string }
interface ExportPreview {
  top: string; root: string;
  totals: { audio: number; durationSec: number; voiceSec: number; bytes: number; forced: number; skippedForced: number };
  counties: Array<{ name: string; area: string; audio: number; durationSec: number; forced: number }>;
  /** 第一条音频所在区县的路径示例（含三级 dataset_info、metadata，勾了发音人信息表时含其它文件） */
  sampleTree: string[];
  /** 交付格式自检：有 errors 不能导出 */
  check: { ok: boolean; errors: string[]; warnings: string[] };
  /** 提醒明细：不规范的方言文本（最多 100 条）、累计超 2 小时的发音人 */
  issues?: {
    badCount: number;
    badTranscripts: Array<{ audioId: string; text: string; problems: string[]; packageId: number; workerName: string | null }>;
    overQuota: Array<{ place: string; spCode: string; workerName: string | null; voiceSec: number }>;
  };
}
interface ExportRow {
  id: number; status: string; createdAt: string; audioCount: number; bytes: number; progress: number; error: string | null; createdBy: string; batchId: number | null;
  options: { onlyNew?: boolean; dsDate?: string; supplier?: string; phase?: string; packageIds?: number[] }; regionIds: number[]; purgedAt: string | null; expiresAt: string | null;
  /** 上传到甲方 OSS */
  ossStatus: 'running' | 'done' | 'failed' | null; ossTotal: number | null; ossDone: number | null; ossBytes: number | null; ossPrefix: string | null;
  ossError: string | null; ossFinishedAt: string | null; ossBy: string | null;
}

const route = useRoute();
const router = useRouter();
const now = useNow();
const id = Number(route.params.id);
const batch = ref<Batch | null>(null);
const pkgs = ref<Pkg[]>([]);
/** 未分包的句子（从任务包里移出来的） */
const loose = ref<Loose[]>([]);
const error = ref('');
/** 正在加载批次（首次加载时显示“加载中”） */
const loading = ref(false);
const countyFilter = ref('');
const statusFilter = ref('');


async function load() {
  loading.value = true;
  try {
    const d = await get<{ batch: Batch; packages: Pkg[]; unassigned: Loose[] }>(`/api/batches/${id}`);
    batch.value = d.batch;
    pkgs.value = d.packages;
    loose.value = d.unassigned ?? [];
    loosePicked.value = new Set([...loosePicked.value].filter((x) => loose.value.some((l) => l.id === x)));
    error.value = '';
  } catch (err) {
    error.value = errMsg(err);
  } finally {
    loading.value = false;
  }
  await loadLabel();
}

// ---------- 标注平台：审核通过的录音自动推成待标注任务 ----------
interface LabelStatus { ready: boolean; projectId: number | null; synced: number; pending: number; url: string | null; labelUrl: string }
const label = ref<LabelStatus | null>(null);
const labelMsg = ref('');
async function loadLabel() {
  label.value = await get<LabelStatus>(`/api/batches/${id}/label`).catch(() => null);
}
async function labelSync() {
  labelMsg.value = '';
  try {
    const r = await post<{ created: number }>(`/api/batches/${id}/label-sync`, {});
    labelMsg.value = `已补推 ${r.created} 条`;
    await loadLabel();
  } catch (err) {
    labelMsg.value = (err as Error).message;
  }
}

const counties = computed(() => [...new Map(pkgs.value.map((p) => [p.regionId, `${p.city || p.province} · ${p.county}`])).entries()]);
/** 状态筛选：“unpublished” = 还没发布的包；“open” 只算已发布、等人领的 */
const statusOk = (p: Pkg, f: string) => !f || (f === 'unpublished' ? p.status === 'open' && !p.published : f === 'open' ? p.status === 'open' && p.published : p.status === f);
const shown = computed(() => pkgs.value.filter((p) => (!countyFilter.value || p.regionId === Number(countyFilter.value)) && statusOk(p, statusFilter.value)));
const PAGE = 50;
const { page, paged } = useClientPage(() => shown.value, PAGE);
watch([countyFilter, statusFilter], () => (page.value = 1));
const stats = computed(() => {
  const s = { sentences: 0, recorded: 0, forced: 0, duration: 0, open: 0, claimed: 0, submitted: 0, approved: 0, workers: new Set<number>() };
  for (const p of pkgs.value) {
    s.sentences += p.size;
    s.recorded += p.recorded;
    s.forced += p.forced;
    s.duration += p.durationSec;
    s[p.status]++;
    if (p.workerId) s.workers.add(p.workerId);
  }
  return s;
});

// ---------- 确认弹窗（替代浏览器 confirm / prompt） ----------
interface Ask { title: string; message: string; okText?: string; danger?: boolean; input?: string; resize?: boolean; run: () => Promise<unknown> }
const ask = ref<Ask | null>(null);
const askInput = ref('');
const askBusy = ref(false);
async function runAsk() {
  const a = ask.value;
  if (!a) return;
  askBusy.value = true;
  try {
    await a.run();
    if (ask.value === a) ask.value = null;
  } catch (err) {
    toast((err as Error).message, 'bad');
  } finally {
    askBusy.value = false;
  }
}

function rename() {
  askInput.value = batch.value?.name ?? '';
  ask.value = {
    title: '修改批次名称', message: '批次名称也是导出语音包的顶层目录名。', okText: '保存', input: '批次名称',
    run: async () => {
      const n = askInput.value.trim();
      if (!n) throw new Error('名称不能为空');
      await patch(`/api/batches/${id}`, { name: n });
      await load();
      toast('已改名');
    },
  };
}

function remove() {
  ask.value = {
    title: `删除批次“${batch.value?.name}”？`, message: '任务包和句子一起删除，不能恢复。', okText: '删除批次', danger: true,
    run: async () => {
      await del(`/api/batches/${id}`);
      toast('批次已删除');
      await router.replace('/admin/batches');
    },
  };
}

function setStatus(status: Batch['status']) {
  const t = {
    published: ['发布整个批次？', `全部 ${pkgs.value.length} 个任务包都会发布，对应区县的兼职就能看到并领取。只想发布一部分，可以在任务包列表里勾选后点“发布选中”。${loose.value.length ? `注意：还有 ${loose.value.length} 句未分包，兼职看不到。` : ''}`, '全部发布'],
    closed: ['结束这个批次？', '兼职不能再领新的包，已领的可以继续录完。', '结束批次'],
    draft: ['撤回为未发布？', '还没人领的包兼职就看不到了，已领的不受影响。', '撤回'],
  }[status];
  ask.value = {
    title: t[0], message: t[1], okText: t[2], danger: status !== 'published',
    run: async () => {
      await post(`/api/batches/${id}/status`, { status });
      await load();
      toast(status === 'published' ? '已发布' : status === 'closed' ? '批次已结束' : '已撤回为未发布');
    },
  };
}

// ---------- 任务包抽屉、批量审核 ----------
const drawerId = ref<number | null>(null);
const picked = ref(new Set<number>());
/** 当前列表里它后面的下一个待审核包 */
function nextOf(id: number) {
  const list = shown.value;
  const i = list.findIndex((p) => p.id === id);
  const other = (p: Pkg) => p.status === 'submitted' && p.id !== id;
  return (list.slice(i + 1).find(other) ?? list.find(other))?.id ?? null;
}
const pickable = computed(() => paged.value.filter((p) => p.status === 'submitted' || p.status === 'open'));
const pickedPkgs = computed(() => pkgs.value.filter((p) => picked.value.has(p.id)));
const pickedSubmitted = computed(() => pickedPkgs.value.filter((p) => p.status === 'submitted'));
const pickedToPublish = computed(() => pickedPkgs.value.filter((p) => p.status === 'open' && !p.published));
const pickedToHide = computed(() => pickedPkgs.value.filter((p) => p.status === 'open' && p.published));
/** 还没发布的包（批次已发布时显示“发布剩余”） */
const unpublished = computed(() => pkgs.value.filter((p) => p.status === 'open' && !p.published));
function pick(id: number) {
  const s = new Set(picked.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  picked.value = s;
}
function pickAll(on: boolean) {
  picked.value = new Set(on ? pickable.value.map((p) => p.id) : []);
}
const pkgLabel = (id: number) => { const p = pkgs.value.find((x) => x.id === id); return p ? `${p.county}${pkgName(p)}` : `#${id}`; };
function approvePicked(force = false, lowMsg = '') {
  const ids = pickedSubmitted.value.map((p) => p.id);
  const n = ids.length;
  ask.value = {
    title: force ? '方言文本正确率不达标，仍然通过？' : `批量通过 ${n} 个任务包？`, message: force ? lowMsg : '建议先抽查试听几句再批量通过。', okText: force ? '仍然通过' : '全部通过', danger: force,
    run: async () => {
      try {
        await approvePackages('/api/batches/packages/approve', ids, force);
      } catch (err) {
        if (err instanceof LowAccuracyError) return approvePicked(true, lowAccuracyMessage(err, (id) => pkgLabel(id)));
        throw err;
      }
      picked.value = new Set();
      await load();
      await loadExportPreview();
      toast(`已通过 ${n} 个任务包`);
    },
  };
}

/** 只发布（或取消发布）选中的包；批次还没发布时一起发布 */
function publishPicked(on: boolean, list = on ? pickedToPublish.value : pickedToHide.value) {
  const n = list.length;
  const names = list.slice(0, 3).map((p) => `${p.county}${pkgName(p)}`).join('、') + (n > 3 ? ` 等 ${n} 个包` : '');
  ask.value = on
    ? {
      title: `发布 ${n} 个任务包？`,
      message: `${names}。对应区县的兼职就能看到并领取${batch.value?.status === 'draft' ? '；批次也会变成“已发布”，其它包仍然不可见' : ''}。`,
      okText: '发布',
      run: async () => {
        await post(`/api/batches/${id}/packages/publish`, { ids: list.map((p) => p.id), published: true });
        picked.value = new Set();
        await load();
        toast(`已发布 ${n} 个任务包`);
      },
    }
    : {
      title: `取消发布 ${n} 个任务包？`, message: `${names}。兼职就看不到了（已经被领走的不受影响）。`, okText: '取消发布', danger: true,
      run: async () => {
        await post(`/api/batches/${id}/packages/publish`, { ids: list.map((p) => p.id), published: false });
        picked.value = new Set();
        await load();
        toast(`已取消发布 ${n} 个任务包`);
      },
    };
}
function renamePkg(p: Pkg) {
  askInput.value = p.name ?? '';
  ask.value = {
    title: `给 ${p.county} · 第 ${p.seq} 包改名`, message: '名字会显示在后台和兼职端；留空恢复为“第 N 包”。', okText: '保存', input: `第 ${p.seq} 包`,
    run: async () => {
      await patch(`/api/batches/packages/${p.id}`, { name: askInput.value.trim() });
      await load();
      toast(askInput.value.trim() ? '已改名' : '已恢复默认名称');
    },
  };
}

// ---------- 调整任务包：拆分、未分包的句子 ----------
const splitTarget = ref<Pkg | null>(null);
const loosePicked = ref(new Set<number>());
const looseTo = ref('new');
const looseBusy = ref(false);
/** 选中的未分包句子所在区县（只能放进同一区县的包） */
const looseRegion = computed(() => {
  const r = new Set(loose.value.filter((l) => loosePicked.value.has(l.id)).map((l) => l.regionId));
  return r.size === 1 ? [...r][0] : null;
});
const looseTargets = computed(() => pkgs.value.filter((p) => p.status === 'open' && p.regionId === looseRegion.value));
const looseGroups = computed(() => [...new Map(loose.value.map((l) => [l.regionId, `${l.city || l.province} · ${l.county}`])).entries()]
  .map(([rid, name]) => ({ rid, name, items: loose.value.filter((l) => l.regionId === rid) })));
function pickLoose(lid: number) {
  const s = new Set(loosePicked.value);
  if (s.has(lid)) s.delete(lid);
  else s.add(lid);
  // 只能同时选一个区县的句子：点了别的区县就换成那个区县
  const rid = loose.value.find((l) => l.id === lid)?.regionId;
  loosePicked.value = new Set([...s].filter((x) => loose.value.find((l) => l.id === x)?.regionId === rid));
}
function pickLooseGroup(rid: number, on: boolean) {
  loosePicked.value = new Set(on ? loose.value.filter((l) => l.regionId === rid).map((l) => l.id) : []);
}
async function placeLoose() {
  if (looseRegion.value === null) return;
  const to = looseTo.value === 'new' || !looseTargets.value.some((p) => String(p.id) === looseTo.value) ? 'new' : Number(looseTo.value);
  const n = loosePicked.value.size;
  const seq = typeof to === 'number' ? looseTargets.value.find((p) => p.id === to)?.seq : null;
  looseBusy.value = true;
  try {
    await post(`/api/batches/${id}/sentences/move`, { sentenceIds: [...loosePicked.value], to });
    loosePicked.value = new Set();
    looseTo.value = 'new';
    await load();
    toast(to === 'new' ? `已用 ${n} 句新建任务包` : `已把 ${n} 句放进第 ${seq} 包`);
  } catch (err) {
    toast((err as Error).message, 'bad');
  } finally {
    looseBusy.value = false;
  }
}

// ---------- 导出语音包（甲方交付格式，导出一次即可交付） ----------
const SUPPLIER_KEY = 'shiyin.export.supplier';
const SUPPLIER_RE = /^[a-z0-9]{1,40}$/;
/** 北京时间今天 YYYYMMDD */
const todayDs = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
const exp = reactive({
  onlyNew: true, includeForced: true, reviewedOnly: true,
  /** 供应商拼音：记住上次填的 */
  // 甲方 OSS 给我们的目录是 source_chunke：以前记住的 hangzhouchunke 不再用
  supplier: (localStorage.getItem(SUPPLIER_KEY) ?? '').replace(/^hangzhouchunke$/, '') || 'chunke',
  /** 阶段：空 = 跟批次（批次加载后填上） */
  phase: '' as '' | '试录' | '正式',
  dsDate: todayDs(),
  /** 时间戳口径：默认文件整段，与测试通过的样例一致 */
  timing: 'file' as 'voice' | 'file',
  speakerIdUpper: false,
  metaSuffix: '',
  /** 附带发音人信息表：默认不带，甲方要求时勾选 */
  speakerSheet: false,
  /** 只导出这些区县（空 = 全部）：甲方按区县验收，合格的先单独打包交付 */
  regionIds: [] as number[],
  /** 只推送这些任务包（空 = 全部可推送的）：按区县勾任务包 */
  packageIds: [] as number[],
});

// ---------- 推送范围：每个区县有多少可推送、勾哪些任务包 ----------
interface PushPkg { id: number; regionId: number; status: string; allAudio: number; allSec: number; exportedAudio: number; audio: number; durationSec: number; voiceSec: number; forced: number; exportedSec: number; pushedSec: number; pushedVoiceSec: number }
const pushable = ref<PushPkg[]>([]);
let pushSeq = 0;
async function loadPushable() {
  const my = ++pushSeq;
  const q = new URLSearchParams({ reviewedOnly: String(exp.reviewedOnly), onlyNew: String(exp.onlyNew), includeForced: String(exp.includeForced) });
  try {
    const r = await get<{ packages: PushPkg[] }>(`/api/batches/${id}/export/pushable?${q}`);
    if (my !== pushSeq) return;
    pushable.value = r.packages;
    // 勾选里去掉现在没有可推送内容的包
    const has = new Set(r.packages.filter((p) => p.audio > 0).map((p) => p.id));
    const keep = exp.packageIds.filter((x) => has.has(x));
    if (keep.length !== exp.packageIds.length) exp.packageIds = keep;
  } catch (err) {
    if (my === pushSeq) toast(`可推送统计加载失败：${errMsg(err)}`, 'bad');
  }
}
/** 甲方要求：每个区县第一次推送满 10 小时，之后每次满 30 小时（口径待甲方确认，先按音频总长） */
const FIRST_PUSH_SEC = 10 * 3600;
const NEXT_PUSH_SEC = 30 * 3600;
const openCounty = ref(new Set<number>());
/** 只看能推送的区县（默认开） */
const pushOnlyReady = ref(true);
/** 区县里没算进“可推送”的录音在哪：待审核 / 录制中 / 已导出过 / 强制提交 */
function pushWhy(list: PushPkg[]) {
  const rest = list.filter((p) => p.allAudio > p.audio);
  const part = (l: PushPkg[], label: string) => (l.length ? `${l.length} 包${label} · ${fmtHours(l.reduce((a, p) => a + p.allSec, 0))}` : '');
  const out = [
    part(rest.filter((p) => p.status === 'submitted'), '待审核'),
    part(rest.filter((p) => p.status === 'claimed'), '录制中'),
    part(rest.filter((p) => p.status === 'approved' && p.exportedAudio > 0 && !p.audio), '已导出过'),
  ].filter(Boolean);
  const forced = rest.filter((p) => p.status === 'approved' && !p.exportedAudio && p.audio < p.allAudio);
  if (forced.length && !exp.includeForced) out.push(`${forced.length} 包含强制提交（没勾“包含强制提交的”）`);
  if (!out.length && !list.some((p) => p.allAudio)) out.push('还没有录音');
  return out.join('；');
}
function toggleOpenCounty(rid: number) {
  const s = new Set(openCounty.value);
  if (s.has(rid)) s.delete(rid);
  else s.add(rid);
  openCounty.value = s;
}
const pushCounties = computed(() => {
  const all = !exp.packageIds.length;
  const sel = new Set(exp.packageIds);
  return counties.value.map(([rid, name]) => {
    const list = pushable.value.filter((p) => p.regionId === rid);
    const ready = list.filter((p) => p.audio > 0);
    const picked = ready.filter((p) => all || sel.has(p.id));
    const sum = (l: PushPkg[], k: 'audio' | 'durationSec' | 'voiceSec') => l.reduce((a, p) => a + p[k], 0);
    const pushedSec = list.reduce((a, p) => a + p.pushedSec, 0);
    const need = pushedSec > 0 ? NEXT_PUSH_SEC : FIRST_PUSH_SEC;
    return {
      rid, name, ready, pickedCount: picked.length,
      audio: sum(ready, 'audio'), durationSec: sum(ready, 'durationSec'), voiceSec: sum(ready, 'voiceSec'),
      pickedAudio: sum(picked, 'audio'), pickedSec: sum(picked, 'durationSec'), pickedVoice: sum(picked, 'voiceSec'),
      pushedSec, pushedVoiceSec: list.reduce((a, p) => a + p.pushedVoiceSec, 0), need, first: pushedSec <= 0,
      state: !picked.length ? 'none' : picked.length === ready.length ? 'all' : 'some',
      why: pushWhy(list),
    };
  }).sort((x, y) => Number(y.ready.length > 0) - Number(x.ready.length > 0));
});
const pushShown = computed(() => (pushOnlyReady.value ? pushCounties.value.filter((c) => c.ready.length) : pushCounties.value));
const pushTotal = computed(() => pushCounties.value.reduce((a, c) => ({ pkgs: a.pkgs + c.pickedCount, audio: a.audio + c.pickedAudio, sec: a.sec + c.pickedSec, voice: a.voice + c.pickedVoice }), { pkgs: 0, audio: 0, sec: 0, voice: 0 }));
/** 当前勾选（空 = 全部）展开成具体的任务包 id */
const pickedPushIds = () => (exp.packageIds.length ? [...exp.packageIds] : pushable.value.filter((p) => p.audio > 0).map((p) => p.id));
function setPushPkgs(ids: number[]) {
  const ready = pushable.value.filter((p) => p.audio > 0).map((p) => p.id);
  // 全选了等于“全部”
  exp.packageIds = ids.length && ids.length < ready.length ? ids : ids.length ? [] : [-1];
}
function toggleCountyPush(rid: number, on: boolean) {
  const inCounty = new Set(pushable.value.filter((p) => p.regionId === rid && p.audio > 0).map((p) => p.id));
  const now = pickedPushIds().filter((x) => x > 0 && !inCounty.has(x));
  setPushPkgs(on ? [...now, ...inCounty] : now);
}
function togglePushPkg(pid: number) {
  const now = pickedPushIds().filter((x) => x > 0);
  setPushPkgs(now.includes(pid) ? now.filter((x) => x !== pid) : [...now, pid]);
}
const isPushPicked = (pid: number) => !exp.packageIds.length || exp.packageIds.includes(pid);
const pushPkg = (pid: number) => {
  const p = pkgs.value.find((x) => x.id === pid);
  return { name: p ? pkgName(p) : `#${pid}`, worker: p?.workerName ?? '—' };
};
const pushPkgLabel = (pid: number) => {
  const p = pkgs.value.find((x) => x.id === pid);
  return p ? `${pkgName(p)}${p.workerName ? ` · ${p.workerName}` : ''}` : `#${pid}`;
};
watch(() => [exp.reviewedOnly, exp.onlyNew, exp.includeForced], () => void loadPushable());
const expPreview = ref<ExportPreview | null>(null);
const exportsList = ref<ExportRow[]>([]);
const expBusy = ref(false);
/** 选项本身的格式问题（不发请求，直接提示） */
const expOptError = computed(() => {
  if (!SUPPLIER_RE.test(exp.supplier.trim())) return '供应商拼音只能是小写字母和数字，如 chunke';
  if (!/^\d{8}(_[1-9]\d{0,2})?$/.test(exp.dsDate.trim())) return '日期分区格式为 YYYYMMDD，第 N 次返修写 YYYYMMDD_N（如 20261015_1）';
  if (!/^[_a-z0-9]{0,20}$/.test(exp.metaSuffix.trim())) return 'metadata 后缀只能是小写字母、数字和下划线，如 _train';
  return '';
});
/** 内部明细（Excel，不含音频）：按导出面板选的区县 */
const internalDetailUrl = computed(() => {
  const rids = exp.packageIds.length ? [...new Set(pushable.value.filter((p) => exp.packageIds.includes(p.id)).map((p) => p.regionId))] : exp.regionIds;
  return `/api/batches/${id}/internal-detail.xlsx${rids.length ? `?regionIds=${rids.join(',')}` : ''}`;
});
const expParams = () => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(exp)) if (v !== '') q.set(k, String(typeof v === 'string' ? v.trim() : v));
  return q;
};
/** 目录结构示例：把示例路径拆成树 */
const expTree = computed(() => {
  const out: Array<{ key: string; depth: number; name: string; dir: boolean }> = [];
  const seen = new Set<string>();
  for (const p of expPreview.value?.sampleTree ?? []) {
    const parts = p.split('/');
    parts.forEach((name, i) => {
      const key = parts.slice(0, i + 1).join('/');
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ key, depth: i, name, dir: i < parts.length - 1 });
    });
  }
  return out;
});
const expCanRun = computed(() => !!expPreview.value?.totals.audio && !!expPreview.value?.check.ok && !expOptError.value && !expBusy.value);

/** 导出预估：勾选项连着改时可能乱序返回，只认最后一次请求的结果；失败弹 toast，不再静默 */
let previewSeq = 0;
async function loadExportPreview() {
  const my = ++previewSeq;
  if (expOptError.value || exp.packageIds[0] === -1) {
    expPreview.value = null;
    return;
  }
  try {
    const r = await get<ExportPreview>(`/api/batches/${id}/export/preview?${expParams()}`);
    if (my === previewSeq) expPreview.value = r;
  } catch (err) {
    if (my === previewSeq) toast(`导出预估加载失败：${errMsg(err)}`, 'bad');
  }
}
/** 导出进度轮询：有生成中的导出就每 1.5 秒刷新；出错退避重试并显示错误；卸载后不再续定时器 */
let wasRunning = false;
const { run: loadExports, error: exportsError } = usePoller(async () => {
  exportsList.value = (await get<ExportRow[]>('/api/exports?kind=batch')).filter((e) => e.batchId === id);
  const running = exportsList.value.some((e) => e.status === 'running');
  const uploading = exportsList.value.some((e) => e.ossStatus === 'running');
  // 上一轮还在生成（这一轮可能刚生成完）：顺便刷新预估（“只导出新增”的条数会变）
  if (wasRunning) {
    void loadExportPreview();
    void loadPushable();
  }
  wasRunning = running;
  return running || uploading;
});

// ---------- 上传到甲方 OSS ----------
const ossCfg = ref<{ enabled: boolean; bucket: string; prefix: string; supplier: string } | null>(null);
onMounted(() => void get<typeof ossCfg.value>('/api/exports/oss-config').then((c) => (ossCfg.value = c)).catch(() => {}));
const ossDir = (e: ExportRow) => `oss://${ossCfg.value?.bucket}/${ossCfg.value?.prefix}source_${e.options.supplier}/${e.options.phase}/ds_${e.options.dsDate}/`;
/**
 * 本批次已上传到甲方 OSS 的日期分区（没作废的）。甲方规则：整批不通过重新提交时，在原日期后加 _N（第 N 次返修）。
 * 这里按最近一次上传的日期算出下一个 _N，供一键填入；当前填的分区已上传过时提示会被拦下。
 */
const uploadedDs = computed(() => {
  const list = exportsList.value.filter((e) => e.status !== 'voided' && e.ossStatus && e.options.dsDate && e.options.phase === (exp.phase || batch.value?.phase));
  return [...new Map(list.map((e) => [e.options.dsDate!, e.id])).entries()].map(([ds, id]) => ({ ds, id }));
});
const nextRework = computed(() => {
  if (!uploadedDs.value.length) return '';
  const base = (exp.dsDate.trim().split('_')[0].match(/^\d{8}$/) && uploadedDs.value.some((u) => u.ds.split('_')[0] === exp.dsDate.trim().split('_')[0]))
    ? exp.dsDate.trim().split('_')[0]
    : uploadedDs.value[0].ds.split('_')[0];
  const max = Math.max(0, ...uploadedDs.value.filter((u) => u.ds.split('_')[0] === base).map((u) => Number(u.ds.split('_')[1] ?? 0)));
  return `${base}_${max + 1}`;
});
const dsTaken = computed(() => uploadedDs.value.find((u) => u.ds === exp.dsDate.trim()));

/** 上传确认弹窗：预检 + 完整信息 + 输入日期分区名，见 OssUploadDialog */
const ossDialog = ref<number | null>(null);
function ossUpload(e: ExportRow) {
  ossDialog.value = e.id;
}
function ossStarted() {
  ossDialog.value = null;
  toast('已开始上传到甲方 OSS，可以离开这个页面');
  void loadExports();
}
watch(exp, () => {
  if (SUPPLIER_RE.test(exp.supplier.trim())) localStorage.setItem(SUPPLIER_KEY, exp.supplier.trim());
  void loadExportPreview();
});
async function doExport() {
  if (!expCanRun.value) return;
  expBusy.value = true;
  try {
    if (await run(() => post(`/api/batches/${id}/export`, Object.fromEntries(expParams())), '已开始生成交付包，生成好后在“导出记录”里下载或上传到甲方 OSS')) {
      wasRunning = true;
      await loadExports();
      document.getElementById('exp-records')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      // 服务端自检没过（或数据刚变了）：刷新预览，把错误列出来
      void loadExportPreview();
    }
  } finally {
    expBusy.value = false;
  }
}

/** 加载批次；成功后再加载导出相关的数据（首次失败时可点“重试”再来一次） */
async function init() {
  await load();
  if (batch.value && !exp.phase) exp.phase = batch.value.phase === '正式' ? '正式' : '试录';
  if (batch.value) await Promise.all([loadExportPreview(), loadExports(), loadPushable(), loadRejections()]);
}
onMounted(init);

const fmtTime = fmtDateTime;

/** 页签：任务包 / 导出交付包 / 甲方退回；记在地址栏 ?tab=，刷新后还是这一页 */
type Tab = 'packages' | 'export' | 'reject';
const TABS: Tab[] = ['packages', 'export', 'reject'];
const tab = ref<Tab>(TABS.includes(route.query.tab as Tab) ? (route.query.tab as Tab) : 'packages');
function setTab(t: Tab) {
  tab.value = t;
  void router.replace({ query: { ...route.query, tab: t === 'packages' ? undefined : t } });
}
const exportRunning = computed(() => exportsList.value.some((e) => e.status === 'running' || e.ossStatus === 'running'));
/** 提醒里有明细的两类，单独展示；其余原样列出 */
const otherWarnings = computed(() => (expPreview.value?.check.warnings ?? []).filter((w) =>
  !(expPreview.value?.issues && (/条转写不符合规范/.test(w) || w.startsWith('发音人累计有效时长超过')))));

// ---------- 甲方退回（按句）：粘贴甲方给的文件名 / 文本 → 匹配 → 勾选 → 退回 ----------
interface RejMatch { recordingId: string; audioId: string; sentenceId: number; packageId: number; package: string; county: string; workerName: string; text: string; lineNo: number | null; durationSec: number }
interface RejRow {
  id: number; audioId: string; text: string; durationSec: number; reason: string; createdAt: string; workerName: string | null; createdBy: string | null;
  province: string | null; city: string | null; county: string | null; toPackageId: number | null; toSeq: number | null; toName: string | null; toStatus: string | null;
}
const rejText = ref('');
const rejReason = ref('');
const rejMatch = ref<{ matched: RejMatch[]; unmatched: Array<{ line: string; reason: string }>; ambiguous: string[]; lines: number } | null>(null);
/** 刚退回新建的返修包（未发布）：给一个“发布”按钮 */
const rejCreated = ref<Array<{ id: number; county: string; size: number }>>([]);
// 手动选择：区县 → 任务包 → 勾录音
interface PickRegion { regionId: number; county: string; count: number; durationSec: number; packages: Array<{ packageId: number; package: string; workerNames: string; count: number; durationSec: number }> }
const rejMode = ref<'paste' | 'pick'>('paste');
const pickTree = ref<PickRegion[] | null>(null);
const pickRegion = ref<number | ''>('');
const pickPkg = ref<number | ''>('');
const pickRows = ref<RejMatch[] | null>(null);
const pickSel = ref(new Set<string>());
async function loadPickTree() {
  try {
    pickTree.value = (await get<{ regions: PickRegion[] }>(`/api/batches/${id}/client-reject/delivered`)).regions;
  } catch (err) {
    toast(errMsg(err), 'bad');
  }
}
watch(rejMode, (m) => {
  if (m === 'pick' && !pickTree.value) void loadPickTree();
});
watch(pickRegion, () => {
  pickPkg.value = '';
  pickRows.value = null;
});
watch(pickPkg, async (pid) => {
  pickRows.value = null;
  pickSel.value = new Set();
  if (!pid) return;
  try {
    const r = await get<{ recordings: RejMatch[] }>(`/api/batches/${id}/client-reject/delivered?packageId=${pid}`);
    if (pickPkg.value === pid) pickRows.value = r.recordings;
  } catch (err) {
    toast(errMsg(err), 'bad');
  }
});
const pickPackages = computed(() => pickTree.value?.find((g) => g.regionId === pickRegion.value)?.packages ?? []);
const inRejList = (rid: string) => !!rejMatch.value?.matched.some((m) => m.recordingId === rid);
function togglePick(rid: string) {
  const n = new Set(pickSel.value);
  if (n.has(rid)) n.delete(rid);
  else n.add(rid);
  pickSel.value = n;
}
/** 把手动勾的录音并进退回清单（已在清单里的不重复） */
function addPicked() {
  const add = (pickRows.value ?? []).filter((m) => pickSel.value.has(m.recordingId) && !inRejList(m.recordingId));
  if (!add.length) return;
  const cur = rejMatch.value ?? { matched: [], unmatched: [], ambiguous: [], lines: 0 };
  rejMatch.value = { ...cur, matched: [...cur.matched, ...add] };
  rejPicked.value = new Set([...rejPicked.value, ...add.map((m) => m.recordingId)]);
  pickSel.value = new Set();
  toast(`已加入退回清单 ${add.length} 条`);
}
function removeRej(rid: string) {
  if (!rejMatch.value) return;
  rejMatch.value = { ...rejMatch.value, matched: rejMatch.value.matched.filter((m) => m.recordingId !== rid) };
  const n = new Set(rejPicked.value);
  n.delete(rid);
  rejPicked.value = n;
}
function publishRework() {
  const ids = rejCreated.value.map((p) => p.id);
  if (!ids.length) return;
  ask.value = {
    title: `发布 ${ids.length} 个返修包？`,
    message: `发布后对应区县的兼职就能看到并领取重录：${rejCreated.value.map((p) => `${p.county}（${p.size} 句）`).join('、')}。`,
    okText: '发布',
    run: async () => {
      await post(`/api/batches/${id}/packages/publish`, { ids, published: true });
      toast(`已发布 ${ids.length} 个返修包`);
      rejCreated.value = [];
      await Promise.all([load(), loadRejections()]);
    },
  };
}
const rejPicked = ref(new Set<string>());
const rejBusy = ref(false);
const rejList = ref<RejRow[]>([]);
async function loadRejections() {
  try {
    rejList.value = await get<RejRow[]>(`/api/batches/${id}/client-rejections`);
  } catch (err) {
    toast(`甲方退回记录加载失败：${errMsg(err)}`, 'bad');
  }
}
async function matchRej() {
  rejBusy.value = true;
  try {
    const m = await post<NonNullable<typeof rejMatch.value>>(`/api/batches/${id}/client-reject/match`, { text: rejText.value });
    // 之前手动加进清单的保留
    const keep = (rejMatch.value?.matched ?? []).filter((x) => !m.matched.some((y) => y.recordingId === x.recordingId));
    rejMatch.value = { ...m, matched: [...m.matched, ...keep] };
    rejPicked.value = new Set([...m.matched.map((x) => x.recordingId), ...keep.filter((x) => rejPicked.value.has(x.recordingId)).map((x) => x.recordingId)]);
  } catch (err) {
    toast(errMsg(err), 'bad');
  } finally {
    rejBusy.value = false;
  }
}
const rejPickedRows = computed(() => rejMatch.value?.matched.filter((m) => rejPicked.value.has(m.recordingId)) ?? []);
const rejPickedSec = computed(() => rejPickedRows.value.reduce((a, m) => a + m.durationSec, 0));
function toggleRej(rid: string) {
  const s = new Set(rejPicked.value);
  if (s.has(rid)) s.delete(rid);
  else s.add(rid);
  rejPicked.value = s;
}
function submitRej() {
  const rows = rejPickedRows.value;
  if (!rows.length) return;
  const reason = rejReason.value.trim();
  if (!reason) return toast('请填写退回原因（甲方验收意见）', 'bad');
  const workers = new Set(rows.map((r) => r.workerName)).size;
  const cs = new Set(rows.map((r) => r.county)).size;
  ask.value = {
    title: '确认甲方退回',
    message: `退回 ${rows.length} 条录音（${fmtHours(rejPickedSec.value)}，${workers} 名兼职、${cs} 个区县）。这些录音作废，时长从兼职实际时长和结算里扣除，兼职能看到退回记录；句子放进每个区县新建的“甲方退回”任务包（未发布，退回后可以一键发布）。不能撤销。`,
    okText: '确认退回', danger: true,
    run: async () => {
      const r = await post<{ rejected: number; packages: Array<{ id: number; county: string; size: number }> }>(`/api/batches/${id}/client-reject`, { recordingIds: rows.map((x) => x.recordingId), reason });
      toast(`已退回 ${r.rejected} 条，新建 ${r.packages.length} 个任务包（未发布）`);
      rejCreated.value = r.packages;
      rejMatch.value = null;
      pickTree.value = null;
      pickRegion.value = '';
      if (rejMode.value === 'pick') void loadPickTree();
      rejText.value = '';
      rejReason.value = '';
      await Promise.all([load(), loadRejections(), loadPushable(), loadExportPreview()]);
    },
  };
}

// ---------- 整体重分：按新的每包句数重切还没人领过的包 ----------
const resplitSize = ref(0);
const freePkgs = computed(() => pkgs.value.filter((p) => p.status === 'open' && !p.lostClaims && !p.recorded));
function openResplit() {
  if (!batch.value) return;
  resplitSize.value = batch.value.packageSize;
  ask.value = {
    title: '调整每包句数，整体重新分包',
    message: `只重分还没人领过的 ${freePkgs.value.length} 个包（共 ${freePkgs.value.reduce((s, p) => s + p.size, 0)} 句），每个区县按原来的句子顺序重新切；已被领取、录制中、待审核、已通过、领过又释放的包不动。重分后包的编号接在保留的包后面；原来的包全部已发布的区县，新包也直接发布。`,
    okText: '重新分包', resize: true,
    run: async () => {
      const n = Number(resplitSize.value);
      if (!Number.isInteger(n) || n < 1) throw new Error('每包句数至少 1 句');
      const r = await post<{ removed: number; created: number; sentences: number }>(`/api/batches/${id}/resplit`, { size: n });
      await load();
      await loadExportPreview();
      toast(r.removed ? `已把 ${r.removed} 个包（${r.sentences} 句）按每包 ${n} 句重分为 ${r.created} 个包` : `没有可以重分的包，已把每包句数改为 ${n}`);
    },
  };
}
const toExport = () => setTab('export');
const mb = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
</script>

<template>
  <div>
    <RouterLink class="back small" to="/admin/batches"><Icon name="back" /> 需求批次</RouterLink>
    <!-- 错误横幅放在 v-if="batch" 外面：首次加载失败也能看到原因并重试 -->
    <p v-if="error" class="banner bad row between">
      <span>{{ batch ? '刷新失败：' : '加载失败：' }}{{ error }}</span>
      <button class="btn sm" :disabled="loading" @click="batch ? load() : init()">{{ loading ? '加载中…' : '重试' }}</button>
    </p>
    <div v-if="!batch && !error" class="panel empty">加载中…</div>
    <template v-if="batch">
    <div class="page-head">
      <div>
        <h1>{{ batch.name }} <button class="btn sm" title="改名" @click="rename">改名</button> <span class="tag" :class="BATCH_STATUS[batch.status].tone">{{ BATCH_STATUS[batch.status].label }}</span></h1>
        <div class="sub">{{ batch.phase }} · 每包 {{ batch.packageSize }} 句 · {{ counties.length }} 个区县 · {{ pkgs.length }} 个任务包</div>
      </div>
      <div class="row">
        <button class="btn" title="按新的每包句数重新分包（只动还没人领过的包）" @click="openResplit">调整每包句数</button>
        <a class="btn" :href="`/api/batches/${id}/text-changes.xlsx`" title="审核时改过方言文本的句子：剔除了哪些字、改了哪些字，用于反馈甲方">正字修改记录</a>
        <button class="btn" title="切到“导出交付包”页签" @click="toExport"><Icon name="download" /> 导出交付包</button>
        <button v-if="batch.status !== 'published'" class="btn primary" @click="setStatus('published')">全部发布</button>
        <button v-if="batch.status === 'published' && unpublished.length" class="btn primary" @click="publishPicked(true, unpublished)">发布剩余 {{ unpublished.length }} 包</button>
        <button v-if="batch.status === 'published'" class="btn" @click="setStatus('closed')">结束</button>
        <button v-if="batch.status === 'published'" class="btn" @click="setStatus('draft')">撤回</button>
        <button v-if="stats.recorded === 0" class="btn danger" title="还没有录音的批次才能删除" @click="remove">删除</button>
      </div>
    </div>

    <div class="stat-row">
      <div class="stat"><div class="label">任务包 待领 / 录制中</div><div class="value">{{ stats.open }} / {{ stats.claimed }}</div></div>
      <div class="stat clickable" :class="{ hot: stats.submitted }" @click="statusFilter = 'submitted'"><div class="label">待审核</div><div class="value">{{ stats.submitted }}<small>包</small></div></div>
      <div class="stat"><div class="label">已通过</div><div class="value ok">{{ stats.approved }}<small>/ {{ pkgs.length }} 包</small></div></div>
      <div class="stat"><div class="label">录制进度</div><div class="value">{{ stats.recorded }}<small>/ {{ stats.sentences }} 句</small></div><div v-if="loose.length" class="small warn">另有 {{ loose.length }} 句未分包</div></div>
      <div class="stat"><div class="label">强制提交</div><div class="value">{{ stats.forced }}<small>句</small></div></div>
      <div class="stat"><div class="label">录音时长</div><div class="value">{{ fmtHours(stats.duration) }}</div></div>
      <div class="stat"><div class="label">参与兼职</div><div class="value">{{ stats.workers.size }}<small>人</small></div></div>
    </div>

    <p v-if="label?.ready" class="banner ok label-bar">
      <Icon name="check" />
      <span class="grow">标注平台：审核通过的录音自动推成待标注任务，已推送 <b>{{ label.synced }}</b> 条<template v-if="label.pending">，<b class="warn-text">{{ label.pending }}</b> 条待推送</template>。{{ labelMsg }}</span>
      <button v-if="label.pending" class="btn sm" @click="labelSync">补推</button>
      <a v-if="label.url" class="btn sm primary" :href="label.url" target="_blank" rel="noopener">打开标注项目</a>
    </p>

    <div class="main-tabs">
      <button :class="{ on: tab === 'packages' }" @click="setTab('packages')">任务包 <span class="cnt">{{ pkgs.length }}</span><span v-if="loose.length" class="tag warn">未分包 {{ loose.length }} 句</span></button>
      <button :class="{ on: tab === 'export' }" @click="setTab('export')">导出交付包<span v-if="exportRunning" class="tag blue">进行中</span></button>
      <button :class="{ on: tab === 'reject' }" @click="setTab('reject')">甲方退回 <span v-if="rejList.length" class="cnt">{{ rejList.length }}</span><span v-if="rejCreated.length" class="tag warn">返修包未发布</span></button>
    </div>

    <template v-if="tab === 'packages'">
    <div class="panel">
      <div class="panel-head">
        <b>任务包</b>
        <div class="row">
          <template v-if="picked.size">
            <span class="small muted">已选 {{ picked.size }} 个</span>
            <button v-if="pickedToPublish.length" class="btn sm primary" @click="publishPicked(true)"><Icon name="upload" /> 发布选中（{{ pickedToPublish.length }}）</button>
            <button v-if="pickedToHide.length" class="btn sm" @click="publishPicked(false)">取消发布（{{ pickedToHide.length }}）</button>
            <button v-if="pickedSubmitted.length" class="btn sm primary" @click="approvePicked()"><Icon name="check" /> 批量通过（{{ pickedSubmitted.length }}）</button>
            <button class="link" @click="picked = new Set()">清空</button>
          </template>
          <button class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button>
        </div>
      </div>
      <div class="toolbar">
        <select v-model="countyFilter" class="input"><option value="">全部区县</option><option v-for="[rid, n] in counties" :key="rid" :value="rid">{{ n }}</option></select>
        <select v-model="statusFilter" class="input"><option value="">全部状态</option><option value="unpublished">未发布</option><option v-for="(v, k) in PACKAGE_STATUS" :key="k" :value="k">{{ v.label }}</option></select>
        <span class="small muted">{{ shown.length }} 个</span>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr>
            <th style="width: 28px"><input type="checkbox" :disabled="!pickable.length" :checked="pickable.length > 0 && pickable.every((p) => picked.has(p.id))" title="全选本页可操作的包（还没人领的、待审核的）" @change="pickAll(($event.target as HTMLInputElement).checked)" /></th>
            <th>区县</th><th>包</th><th>状态</th><th>领取人</th><th>进度</th><th>强制提交</th><th title="包里所有句子甲方参考时长之和">参考时长</th><th>录音时长</th><th title="审核后的方言文本与甲方原文逐字比对：总字数 · 错字数 · 错误占比；正确率低于 95% 标红">方言文本</th><th>时间</th><th></th>
          </tr></thead>
          <tbody>
            <tr v-for="p in paged" :key="p.id" class="clickable" :class="{ picked: picked.has(p.id) }" @click="drawerId = p.id">
              <td @click.stop><input v-if="p.status === 'submitted' || p.status === 'open'" type="checkbox" :checked="picked.has(p.id)" @change="pick(p.id)" /></td>
              <td>{{ p.city || p.province }} · <b>{{ p.county }}</b></td>
              <td class="pkg-name">
                <span :class="{ custom: p.name }">{{ pkgName(p) }}</span> <span class="muted small">{{ p.size }} 句</span>
                <button class="icon-btn" title="改名" @click.stop="renamePkg(p)"><Icon name="edit" /></button>
                <div v-if="p.name" class="small muted">第 {{ p.seq }} 包</div>
              </td>
              <td>
                <span v-if="p.status === 'open' && !p.published" class="tag" :class="UNPUBLISHED.tone" title="兼职看不到；勾选后点“发布选中”">{{ UNPUBLISHED.label }}</span>
                <span v-else class="tag" :class="PACKAGE_STATUS[p.status].tone">{{ PACKAGE_STATUS[p.status].label }}</span>
                <div v-if="p.returnedCount || p.lostClaims" class="small muted">{{ [p.returnedCount ? `退回 ${p.returnedCount} 次` : '', p.lostClaims ? `释放 ${p.lostClaims} 次` : ''].filter(Boolean).join(' · ') }}</div>
              </td>
              <td>{{ p.workerName ?? '—' }}<div v-if="p.orgName" class="small muted">{{ p.orgName }}</div></td>
              <td style="min-width: 140px"><div class="row"><div class="progress grow"><div :style="{ width: `${p.size ? (p.recorded / p.size) * 100 : 0}%` }" /></div><span class="small">{{ p.recorded }}/{{ p.size }}</span></div></td>
              <td :class="p.forced ? 'warn' : 'muted'">{{ p.forced || '—' }}</td>
              <td>{{ p.refSec ? fmtHours(p.refSec) : '—' }}</td>
              <td>{{ p.durationSec ? fmtHours(p.durationSec) : '—' }}</td>
              <td><TextAccuracy :chars="p.textChars" :errors="p.textErrors" :accuracy="p.textAccuracy" /></td>
              <td class="small">
                <template v-if="p.status === 'claimed' && !p.deadlineAt"><span class="warn">退回重录，不限时</span></template>
                <template v-else-if="p.status === 'claimed'"><span :class="leftUrgent(p.deadlineAt, now) ? 'bad' : 'muted'">剩 {{ fmtLeft(p.deadlineAt, now) }}</span></template>
                <template v-else-if="p.status === 'submitted'"><span class="muted">提交于 {{ fmtTime(p.submittedAt) }}</span></template>
                <template v-else-if="p.status === 'approved'"><span class="muted">通过于 {{ fmtTime(p.reviewedAt) }}</span></template>
              </td>
              <td class="nowrap">
                <button v-if="p.status === 'open' && p.size > 1" class="btn sm" title="按每包 N 句拆成几个包" @click.stop="splitTarget = p">拆分</button>
                <button class="btn sm" :class="{ primary: p.status === 'submitted' }" @click.stop="drawerId = p.id">{{ p.status === 'submitted' ? '审核' : p.status === 'open' ? '调整' : '查看' }}</button>
              </td>
            </tr>
            <tr v-if="!shown.length"><td colspan="10" class="empty">没有符合条件的任务包</td></tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="shown.length > PAGE" v-model:page="page" :size="PAGE" :total="shown.length" />
    </div>

    <div v-if="loose.length" class="panel loose-panel">
      <div class="panel-head">
        <div>
          <b>未分包的句子</b><span class="tag warn" style="margin-left: 8px">{{ loose.length }} 句</span>
          <div class="small muted" style="margin-top: 2px">从任务包里移出来的句子暂存在这里，兼职看不到。勾选同一个区县的句子，放进还没人领的任务包或新建一个。</div>
        </div>
      </div>
      <div class="loose-groups">
        <div v-for="g in looseGroups" :key="g.rid" class="loose-group" :class="{ active: looseRegion === g.rid }">
          <label class="loose-head">
            <input type="checkbox" :checked="g.items.every((l) => loosePicked.has(l.id))" :indeterminate.prop="g.items.some((l) => loosePicked.has(l.id)) && !g.items.every((l) => loosePicked.has(l.id))" @change="pickLooseGroup(g.rid, ($event.target as HTMLInputElement).checked)" />
            <Icon name="location" />
            <b>{{ g.name }}</b>
            <span class="small muted">{{ g.items.length }} 句</span>
          </label>
          <div v-for="l in g.items" :key="l.id" class="loose-item" :class="{ picked: loosePicked.has(l.id) }" @click="pickLoose(l.id)">
            <input type="checkbox" :checked="loosePicked.has(l.id)" @click.stop @change="pickLoose(l.id)" />
            <div class="grow">
              <div>{{ l.textDialect }}</div>
              <div class="small muted">{{ l.textMandarin }}</div>
            </div>
          </div>
        </div>
      </div>
      <div class="loose-foot" :class="{ on: looseRegion !== null }">
        <template v-if="looseRegion !== null">
          <span>已选 <b>{{ loosePicked.size }}</b> 句</span>
          <button class="link" @click="loosePicked = new Set()">取消选择</button>
          <span class="grow" />
          <span class="small muted">放进</span>
          <select v-model="looseTo" class="input">
            <option value="new">＋ 新建任务包</option>
            <option v-for="p in looseTargets" :key="p.id" :value="String(p.id)">第 {{ p.seq }} 包（现有 {{ p.size }} 句）</option>
          </select>
          <button class="btn primary" :disabled="looseBusy" @click="placeLoose">确定</button>
        </template>
        <span v-else class="small muted">勾选句子后在这里选择放进哪个任务包</span>
      </div>
    </div>
    </template>

    <template v-else-if="tab === 'export'">
    <div class="panel">
      <div id="export" class="panel-head">
        <b>导出交付包</b>
        <span v-if="ossCfg" class="small" :class="ossCfg.enabled ? 'muted' : 'warn'">{{ ossCfg.enabled ? `甲方 OSS 已开通：oss://${ossCfg.bucket}/${ossCfg.prefix}` : '甲方 OSS 未开通（服务器没配上传密钥），只能下载' }}</span>
      </div>
      <div class="panel-body">
        <ol class="steps">
          <li><b>选范围</b><span>勾区县 / 任务包</span></li>
          <li><b>生成交付包</b><span>自动按甲方格式自检</span></li>
          <li><b>下载或上传到甲方 OSS</b><span>在下方“导出记录”里</span></li>
        </ol>
        <div class="row exp-opts">
          <label class="row small">供应商拼音
            <input v-model="exp.supplier" class="input mono" style="width: 150px" placeholder="chunke" />
          </label>
          <label class="row small">阶段
            <select v-model="exp.phase" class="input">
              <option value="试录">试录</option>
              <option value="正式">正式</option>
            </select>
          </label>
          <label class="row small">日期分区 ds_
            <input v-model="exp.dsDate" class="input mono" style="width: 120px" placeholder="YYYYMMDD" title="首次提交 ds_日期；第 N 次返修提交在后面加 _N，如 20261015_1" />
          </label>
        </div>
        <div v-if="uploadedDs.length" class="small" :class="dsTaken ? 'banner bad' : 'muted'" style="margin: 4px 0 8px">
          本批次已上传到甲方 OSS：<template v-for="(u, i) in uploadedDs" :key="u.ds"><template v-if="i">、</template><span class="mono">ds_{{ u.ds }}</span>（#{{ u.id }}）</template>。
          <template v-if="dsTaken">ds_{{ exp.dsDate.trim() }} 已经传过，同一分区不能再传。</template>
          整批不通过重新提交时，日期分区用原日期加返修轮次：
          <button class="btn sm" type="button" @click="exp.dsDate = nextRework">填入 {{ nextRework }}</button>
        </div>
        <div class="row">
          <label class="row small"><input v-model="exp.reviewedOnly" type="checkbox" /> 只导出审核通过的任务包</label>
          <label class="row small"><input v-model="exp.onlyNew" type="checkbox" /> 只导出上次之后新增的</label>
          <label class="row small"><input v-model="exp.includeForced" type="checkbox" /> 包含强制提交的</label>
        </div>
        <div class="push-scope">
          <div class="row small" style="margin-bottom: 6px">
            <b>推送范围</b>
            <label class="row small"><input type="checkbox" :checked="!exp.packageIds.length" @change="setPushPkgs(($event.target as HTMLInputElement).checked ? [] : [-1])" /> 全部可推送的</label>
            <label class="row small"><input v-model="pushOnlyReady" type="checkbox" /> 只看能推送的区县（{{ pushCounties.filter((c) => c.ready.length).length }}/{{ pushCounties.length }}）</label>
            <span class="muted" title="甲方要求每个区县首次推送满 10 小时、之后每次满 30 小时；按音频总长算，口径待甲方确认">点区县名展开任务包 · 门槛：首推 10 小时、之后每次 30 小时 ⓘ</span>
          </div>
          <table class="grid push-table">
            <thead><tr><th></th><th>区县</th><th>可推送</th><th>音频总长</th><th>有效发声</th><th>已推甲方</th><th>本次选中</th><th>门槛</th></tr></thead>
            <tbody>
              <tr v-if="!pushShown.length"><td colspan="8" class="muted">当前选项下没有可推送的区县<template v-if="pushCounties.length">，取消“只看能推送的区县”看每个区县的原因</template></td></tr>
              <template v-for="c in pushShown" :key="c.rid">
                <tr :class="{ muted: !c.ready.length }">
                  <td><input type="checkbox" :disabled="!c.ready.length" :checked="c.state === 'all'" :indeterminate.prop="c.state === 'some'" @change="toggleCountyPush(c.rid, ($event.target as HTMLInputElement).checked)" /></td>
                  <td><button class="link expander" type="button" :disabled="!c.ready.length" @click="toggleOpenCounty(c.rid)"><span class="caret" :class="{ open: openCounty.has(c.rid) }" :style="{ visibility: c.ready.length ? 'visible' : 'hidden' }">▸</span>{{ c.name }}</button></td>
                  <td :class="{ clickable: c.ready.length }" @click="c.ready.length && toggleOpenCounty(c.rid)">
                    <template v-if="c.ready.length">{{ c.ready.length }} 包 · {{ c.audio }} 条</template><template v-else>0</template>
                    <div v-if="c.why" class="small muted">{{ c.ready.length ? '另有 ' : '' }}{{ c.why }}</div>
                  </td>
                  <td>{{ fmtHours(c.durationSec) }}</td>
                  <td>{{ fmtHours(c.voiceSec) }}</td>
                  <td>{{ c.pushedSec ? fmtHours(c.pushedSec) : '—' }}</td>
                  <td><b v-if="c.pickedCount">{{ c.pickedCount }} 包 · {{ c.pickedAudio }} 条 · {{ fmtHours(c.pickedSec) }}</b></td>
                  <td>
                    <template v-if="c.pickedCount">
                      <span v-if="c.pickedSec >= c.need" class="tag ok">满{{ c.first ? '首推' : '' }} {{ c.need / 3600 }}h</span>
                      <span v-else class="tag warn" :title="c.first ? '首次推送要求满 10 小时' : '之后每次推送要求满 30 小时'">差 {{ fmtHours(c.need - c.pickedSec) }}（{{ c.first ? '首推' : '后续' }} {{ c.need / 3600 }}h）</span>
                    </template>
                  </td>
                </tr>
                <tr v-if="openCounty.has(c.rid) && c.ready.length" class="push-pkgs">
                  <td></td>
                  <td colspan="7">
                    <div class="sub-pkgs">
                      <table class="grid">
                        <thead><tr><th style="width: 28px"></th><th>任务包</th><th>兼职</th><th>条数</th><th>音频总长</th><th>有效发声</th><th>强制提交</th></tr></thead>
                        <tbody>
                          <tr v-for="p in c.ready" :key="p.id" class="clickable" :class="{ on: isPushPicked(p.id) }" @click="togglePushPkg(p.id)">
                            <td><input type="checkbox" :checked="isPushPicked(p.id)" @click.stop @change="togglePushPkg(p.id)" /></td>
                            <td>{{ pushPkg(p.id).name }}</td>
                            <td>{{ pushPkg(p.id).worker }}</td>
                            <td>{{ p.audio }}</td>
                            <td>{{ fmtHours(p.durationSec) }}</td>
                            <td>{{ fmtHours(p.voiceSec) }}</td>
                            <td :class="p.forced ? 'warn' : 'muted'">{{ p.forced || '—' }}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    <div class="small muted" style="margin-top: 4px">{{ c.ready.length }} 个包，已选 {{ c.pickedCount }} 个；点一行勾选 / 取消</div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
          <p class="small" style="margin: 6px 0 0">本次选中 <b>{{ pushTotal.pkgs }}</b> 个任务包 · <b>{{ pushTotal.audio }}</b> 条 · 音频总长 <b>{{ fmtHours(pushTotal.sec) }}</b> · 有效发声 {{ fmtHours(pushTotal.voice) }}</p>
        </div>
        <details class="exp-adv">
          <summary>高级选项（默认与测试通过的样例一致，一般不用改）</summary>
          <div class="row exp-opts">
            <label class="row small">时间戳口径
              <select v-model="exp.timing" class="input">
                <option value="file">文件整段</option>
                <option value="voice">有效发声段</option>
              </select>
            </label>
            <label class="row small">speaker_id
              <select v-model="exp.speakerIdUpper" class="input">
                <option :value="false">小写 spk001</option>
                <option :value="true">大写 SPK001</option>
              </select>
            </label>
            <label class="row small" title="测试阶段对接人曾要求 _train，正式交付不加">metadata 后缀
              <input v-model="exp.metaSuffix" class="input mono" style="width: 80px" placeholder="不加" />
            </label>
            <label class="row small" title="其它文件/发音人信息.xlsx（发音人编号、姓名缩写、性别、年龄、籍贯）。甲方没要求就不要勾"><input v-model="exp.speakerSheet" type="checkbox" /> 附带发音人信息表（甲方要求时勾选）</label>
          </div>
          <p class="small muted" style="margin: 0 0 6px">
            <template v-if="exp.timing === 'voice'">start_time / end_time 是有效发声段的起止，duration = end_time - start_time（不含首尾静音）。</template>
            <template v-else>start_time = 0，end_time = duration = wav 文件长度。</template>
          </p>
          <div v-if="expTree.length" class="exp-tree mono small">
            <div class="muted" style="margin-bottom: 4px">目录结构示例（第一条录音）：</div>
            <div v-for="n in expTree" :key="n.key" :style="{ paddingLeft: `${n.depth * 16}px` }" :class="{ muted: n.dir }">{{ n.name }}{{ n.dir ? '/' : '' }}</div>
          </div>
        </details>
        <p v-if="expOptError" class="banner bad small">{{ expOptError }}</p>
        <p v-if="expPreview" class="small">
          将导出 <b>{{ expPreview.totals.audio }}</b> 条，音频文件总长 {{ fmtHours(expPreview.totals.durationSec) }}、有效发声 {{ fmtHours(expPreview.totals.voiceSec) }}，约 {{ mb(expPreview.totals.bytes) }}<template v-if="expPreview.totals.forced">，其中强制提交 {{ expPreview.totals.forced }} 条</template><template v-if="expPreview.totals.skippedForced">（未包含强制提交 {{ expPreview.totals.skippedForced }} 条）</template>
        </p>
        <div v-if="expPreview?.check.errors.length" class="banner bad small">
          <b>自检未通过（{{ expPreview.check.errors.length }} 项），不能导出：</b>
          <ul class="exp-list"><li v-for="(e, i) in expPreview.check.errors" :key="i">{{ e }}</li></ul>
        </div>
        <div v-if="expPreview?.check.warnings.length" class="banner warn small">
          <b>提醒（不影响导出）</b>
          <div v-if="expPreview.issues?.badCount" class="issue">
            <div><b>{{ expPreview.issues.badCount }} 条方言文本的标点或空格不合甲方规范</b>（如半角标点、多余空格）。甲方按校验准则查，可能被打回；建议先在审核页把文本改好再导出。</div>
            <details>
              <summary>看是哪几条</summary>
              <div class="issue-table">
                <table class="grid">
                  <thead><tr><th>音频编号</th><th>兼职</th><th>方言文本</th><th>问题</th><th></th></tr></thead>
                  <tbody>
                    <tr v-for="b in expPreview.issues.badTranscripts" :key="b.audioId">
                      <td class="mono small">{{ b.audioId }}</td><td class="small">{{ b.workerName ?? '—' }}</td><td>{{ b.text }}</td>
                      <td class="small">{{ b.problems.join('；') }}</td>
                      <td><RouterLink :to="`/admin/review/${b.packageId}`">去改</RouterLink></td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div v-if="expPreview.issues.badCount > expPreview.issues.badTranscripts.length" class="muted">只列出前 {{ expPreview.issues.badTranscripts.length }} 条</div>
            </details>
          </div>
          <div v-if="expPreview.issues?.overQuota.length" class="issue">
            <div><b>{{ expPreview.issues.overQuota.length }} 名发音人累计有效发声超过 2 小时</b>。甲方要求同一发音人不超过 2 小时，超出部分可能不收（结算也按账号上限封顶）。可以照常导出，之后别再给他们派包。</div>
            <ul class="exp-list">
              <li v-for="q in expPreview.issues.overQuota" :key="q.spCode + q.place">{{ q.place }} · <b>{{ q.workerName ?? '—' }}</b> <span class="mono muted">{{ q.spCode }}</span> · 累计 {{ fmtHours(q.voiceSec) }}</li>
            </ul>
          </div>
          <ul v-if="otherWarnings.length" class="exp-list"><li v-for="(w, i) in otherWarnings" :key="i">{{ w }}</li></ul>
          <RouterLink v-if="expPreview.counties.some((c) => !c.area)" to="/admin/regions">去配置片区</RouterLink>
        </div>
        <p v-else-if="expPreview?.check.ok && expPreview.totals.audio" class="banner ok small">自检通过：JSON 合法、音频齐全、时间戳不超长、UTF-8 无 BOM、字段齐全。</p>
        <div class="row">
          <button class="btn primary" :disabled="!expCanRun" @click="doExport"><Icon name="download" /> {{ expBusy ? '提交中…' : '生成交付包' }}</button>
          <a class="btn" :href="internalDetailUrl" title="自己核对、结算用，不要交给甲方：兼职、组织、强制提交、机检问题、审核状态、发音人信息（按上面选的区县）">下载内部明细</a>
        </div>
        <p class="small muted" style="margin: 6px 0 0" title="兼职、组织、强制提交、机检问题等内部数据在“内部明细”里，不进交付包">交付包只含甲方要求的文件；内部数据看“内部明细”。</p>
        <h4 id="exp-records" class="rec-h">导出记录<span class="small muted">生成好后在这里下载，或点“上传到甲方 OSS”</span></h4>
        <p v-if="!exportsList.length" class="small muted">还没有导出过。</p>
        <p v-if="exportsError" class="banner bad small" style="margin: 12px 0 0">导出记录刷新失败：{{ exportsError }}</p>
        <table v-if="exportsList.length" class="grid">
          <thead><tr><th>编号</th><th>时间</th><th>范围</th><th>条数</th><th>大小</th><th>状态</th><th>操作人</th><th>甲方 OSS</th><th></th></tr></thead>
          <tbody>
            <tr v-for="e in exportsList" :key="e.id">
              <td>#{{ e.id }}</td>
              <td class="small">{{ fmtTime(e.createdAt) }}</td>
              <td class="small">{{ e.options.onlyNew ? '新增' : '全部' }}<template v-if="e.options.dsDate"> · ds_{{ e.options.dsDate }}</template><template v-if="e.regionIds?.length && e.regionIds.length < counties.length"> · {{ e.regionIds.length }} 个区县</template><template v-if="e.options.packageIds?.length"> · {{ e.options.packageIds.length }} 个包</template></td>
              <td>{{ e.audioCount }}</td>
              <td>{{ e.bytes ? mb(e.bytes) : '' }}</td>
              <td><span class="tag" :class="e.status === 'done' ? 'ok' : e.status === 'failed' ? 'bad' : 'blue'">{{ { running: `生成中 ${Math.round(e.progress * 100)}%`, done: '已完成', failed: '失败', voided: '已作废' }[e.status] }}</span><div v-if="e.error" class="bad small">{{ e.error }}</div></td>
              <td class="small">{{ e.createdBy }}</td>
              <td class="small" style="max-width: 260px">
                <template v-if="e.ossStatus === 'running'">
                  <span class="tag blue">上传中 {{ e.ossDone ?? 0 }} / {{ e.ossTotal }}</span>
                  <div class="muted">{{ mb(e.ossBytes ?? 0) }}</div>
                </template>
                <template v-else-if="e.ossStatus === 'done'">
                  <span class="tag ok" :title="e.ossPrefix ?? ''">已上传 {{ e.ossTotal }} 个文件</span>
                  <div class="muted">{{ fmtTime(e.ossFinishedAt) }} · {{ e.ossBy }}</div>
                </template>
                <template v-else-if="e.ossStatus === 'failed'">
                  <span class="tag bad">上传未完成 {{ e.ossDone ?? 0 }} / {{ e.ossTotal }}</span>
                  <div class="bad">{{ e.ossError }}</div>
                </template>
                <div v-if="e.status === 'done' && !e.purgedAt && ossCfg?.enabled && e.ossStatus !== 'running'" style="margin-top: 4px">
                  <button class="btn sm" :class="{ primary: !e.ossStatus }" :title="ossDir(e)" @click="ossUpload(e)"><Icon v-if="!e.ossStatus" name="upload" /> {{ e.ossStatus === 'failed' ? '继续上传' : e.ossStatus === 'done' ? '重新上传' : '上传到甲方 OSS' }}</button>
                </div>
                <span v-else-if="e.status === 'done' && !e.purgedAt && ossCfg && !ossCfg.enabled && !e.ossStatus" class="muted" title="服务器没配置 OSS 上传密钥">未开通上传</span>
              </td>
              <td>
                <a v-if="e.status === 'done' && !e.purgedAt" class="btn sm primary" :href="`/api/exports/${e.id}/download`"><Icon name="download" /> 下载</a>
                <span v-else-if="e.purgedAt" class="small muted" title="导出文件到期后自动删除，释放磁盘；需要时重新导出（不勾“只导出新增”）">文件已清理</span>
                <div v-if="e.expiresAt" class="small muted">{{ fmtTime(e.expiresAt) }} 后自动删除</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    </template>

    <template v-else>
    <div class="panel">
      <div id="client-reject" class="panel-head"><b>甲方退回（按句）</b><span v-if="rejList.length" class="small muted">已退回 {{ rejList.length }} 条 · {{ fmtHours(rejList.reduce((a, r) => a + r.durationSec, 0)) }}</span></div>
      <div class="panel-body">
        <p class="small" style="margin-top: 0">甲方验收按句打回时用：<b>选出要退回的录音 → 填原因 → 退回</b>。退回的时长会从兼职的结算里扣掉，句子进新的返修包重录。</p>
        <details class="help">
          <summary>退回会发生什么？</summary>
          <ul>
            <li>只能退回<b>已交付（导出过）且审核通过</b>的录音。</li>
            <li>录音作废，<b>时长从兼职的实际时长和结算里扣除</b>；兼职“我的”页、兼职列表、结算表都能看到。</li>
            <li>句子放进每个区县新建的“甲方退回”任务包（未发布），发布后兼职重新录。</li>
            <li>退回不能撤销。</li>
          </ul>
        </details>
        <div v-if="rejCreated.length" class="banner ok small row" style="gap: 8px">
          <span>刚退回新建了 {{ rejCreated.length }} 个返修包（未发布）：{{ rejCreated.map((p) => `${p.county} ${p.size} 句`).join('、') }}</span>
          <button class="btn sm primary" @click="publishRework">发布这 {{ rejCreated.length }} 个返修包</button>
          <button class="btn sm" @click="rejCreated = []">稍后再说</button>
        </div>
        <div class="seg-tabs">
          <button :class="{ on: rejMode === 'paste' }" @click="rejMode = 'paste'">粘贴甲方清单匹配</button>
          <button :class="{ on: rejMode === 'pick' }" @click="rejMode = 'pick'">按区县、任务包手动选</button>
        </div>
        <template v-if="rejMode === 'paste'">
          <div class="small" style="margin-bottom: 6px">
            粘贴甲方的退回清单，<b>一行一条</b>：音频文件名、audio_id、整句方言文本都行，可以直接从 Excel 复制一列。
            <details class="help inline">
              <summary>格式举例</summary>
            <ul class="paste-help">
              <li><b>音频文件名</b>：可以带路径、带 .wav / .json，大小写都行，如 <span class="mono">ds_20261015/hubei_shiyan_zhuxixian/hubei_shiyan_zhuxixian_spk001_sample003.wav</span></li>
              <li><b>audio_id</b>（metadata 里的编号），如 <span class="mono">hubei_shiyan_zhuxixian_spk001_sample003</span>；一行有多个编号用逗号或空格隔开也行</li>
              <li><b>方言文本</b>（整句，和交付的文本一字不差）：只有这句话在本批次只录过一条时才能对上，对应多条会提示改用文件名</li>
            </ul>
            对不上的行会逐行说明原因。
            </details>
          </div>
          <textarea v-model="rejText" class="input mono" rows="5" placeholder="hubei_shiyan_zhuxixian_spk001_sample003.wav&#10;hubei_shiyan_zhuxixian_spk001_sample007&#10;ds_20261015/hubei_shiyan_zhuxixian/hubei_shiyan_zhuxixian_spk002_sample011.wav&#10;（或整句方言文本）"></textarea>
          <div class="row" style="margin-top: 6px"><button class="btn" :disabled="!rejText.trim() || rejBusy" @click="matchRej">{{ rejBusy ? '匹配中…' : '匹配，加入退回清单' }}</button></div>
        </template>
        <template v-else>
          <p v-if="!pickTree" class="small muted">加载中…</p>
          <p v-else-if="!pickTree.length" class="small muted">这个批次还没有已交付、能退回的录音。</p>
          <template v-else>
            <div class="row" style="gap: 8px; margin-bottom: 6px">
              <select v-model="pickRegion" class="input" style="width: auto; margin: 0">
                <option value="">选区县</option>
                <option v-for="g in pickTree" :key="g.regionId" :value="g.regionId">{{ g.county }}（已交付 {{ g.count }} 条 · {{ fmtHours(g.durationSec) }}）</option>
              </select>
              <select v-model="pickPkg" class="input" style="width: auto; margin: 0" :disabled="!pickRegion">
                <option value="">选任务包</option>
                <option v-for="p in pickPackages" :key="p.packageId" :value="p.packageId">{{ p.package }} · {{ p.workerNames }}（{{ p.count }} 条 · {{ fmtHours(p.durationSec) }}）</option>
              </select>
              <span class="small muted">勾选要退回的句子，点“加入退回清单”；可以换区县 / 任务包继续加</span>
            </div>
            <div v-if="pickRows" class="rej-table">
              <table class="grid">
                <thead><tr>
                  <th><input type="checkbox" :checked="pickRows.length > 0 && pickRows.every((m) => pickSel.has(m.recordingId) || inRejList(m.recordingId))" @change="pickSel = ($event.target as HTMLInputElement).checked ? new Set(pickRows.filter((m) => !inRejList(m.recordingId)).map((m) => m.recordingId)) : new Set()" /></th>
                  <th>行号</th><th>音频编号</th><th>兼职</th><th>方言文本</th><th>时长</th>
                </tr></thead>
                <tbody>
                  <tr v-for="m in pickRows" :key="m.recordingId" :class="{ muted: inRejList(m.recordingId) }">
                    <td><input type="checkbox" :disabled="inRejList(m.recordingId)" :checked="pickSel.has(m.recordingId) || inRejList(m.recordingId)" @change="togglePick(m.recordingId)" /></td>
                    <td class="small">{{ m.lineNo ?? '' }}</td><td class="mono small">{{ m.audioId }}</td><td class="small">{{ m.workerName }}</td>
                    <td class="small">{{ m.text }}<span v-if="inRejList(m.recordingId)" class="tag blue" style="margin-left: 4px">已在清单</span></td><td class="small">{{ m.durationSec.toFixed(1) }} 秒</td>
                  </tr>
                  <tr v-if="!pickRows.length"><td colspan="6" class="muted">这个包里没有能退回的录音</td></tr>
                </tbody>
              </table>
            </div>
            <div v-if="pickRows?.length" class="row" style="margin-top: 6px"><button class="btn" :disabled="!pickSel.size" @click="addPicked">加入退回清单（{{ pickSel.size }} 条）</button></div>
          </template>
        </template>
        <template v-if="rejMatch">
          <h4 class="rej-h">退回清单（{{ rejMatch.matched.length }} 条）</h4>
          <p v-if="rejMatch.lines" class="small">粘贴的 {{ rejMatch.lines }} 行里对上了 {{ rejMatch.lines - rejMatch.unmatched.length - rejMatch.ambiguous.length }} 行<template v-if="rejMatch.unmatched.length">，<span class="bad">{{ rejMatch.unmatched.length }} 行没对上</span></template><template v-if="rejMatch.ambiguous.length">，{{ rejMatch.ambiguous.length }} 行对应多条</template>。</p>
          <div v-if="rejMatch.unmatched.length" class="banner warn small">
            没对上的行：
            <table class="unmatched"><tbody><tr v-for="(u, i) in rejMatch.unmatched" :key="i"><td class="mono">{{ u.line }}</td><td>{{ u.reason }}</td></tr></tbody></table>
          </div>
          <div v-if="rejMatch.ambiguous.length" class="banner warn small">
            这些方言文本对应多条录音，请改用音频文件名：
            <ul class="exp-list"><li v-for="(l, i) in rejMatch.ambiguous" :key="i">{{ l }}</li></ul>
          </div>
          <div v-if="rejMatch.matched.length" class="rej-table">
            <table class="grid">
              <thead><tr><th><input type="checkbox" :checked="rejPicked.size === rejMatch.matched.length" @change="rejPicked = ($event.target as HTMLInputElement).checked ? new Set(rejMatch.matched.map((m) => m.recordingId)) : new Set()" /></th><th>音频编号</th><th>区县</th><th>任务包</th><th>兼职</th><th>方言文本</th><th>时长</th><th></th></tr></thead>
              <tbody>
                <tr v-for="m in rejMatch.matched" :key="m.recordingId">
                  <td><input type="checkbox" :checked="rejPicked.has(m.recordingId)" @change="toggleRej(m.recordingId)" /></td>
                  <td class="mono small">{{ m.audioId }}</td><td class="small">{{ m.county }}</td><td class="small">{{ m.package }}</td>
                  <td class="small">{{ m.workerName }}</td><td class="small">{{ m.text }}</td><td class="small">{{ m.durationSec.toFixed(1) }} 秒</td>
                  <td><button class="btn sm" title="从清单里移除" @click="removeRej(m.recordingId)">移除</button></td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="rejMatch.matched.length" class="row" style="margin-top: 8px; gap: 8px">
            <input v-model="rejReason" class="input" style="flex: 1; margin: 0" maxlength="500" placeholder="退回原因（甲方验收意见，兼职能看到）" />
            <button class="btn danger" :disabled="!rejPickedRows.length || !rejReason.trim()" @click="submitRej">退回选中的 {{ rejPickedRows.length }} 条（{{ fmtHours(rejPickedSec) }}）</button>
          </div>
        </template>
        <details v-if="rejList.length" class="exp-adv" style="margin-top: 10px">
          <summary>退回记录（{{ rejList.length }} 条）</summary>
          <div class="rej-table">
            <table class="grid">
              <thead><tr><th>退回时间</th><th>音频编号</th><th>区县</th><th>兼职</th><th>方言文本</th><th>时长</th><th>原因</th><th>重录任务包</th><th>操作人</th></tr></thead>
              <tbody>
                <tr v-for="r in rejList" :key="r.id">
                  <td class="small">{{ fmtTime(r.createdAt) }}</td><td class="mono small">{{ r.audioId }}</td><td class="small">{{ r.county }}</td>
                  <td class="small">{{ r.workerName }}</td><td class="small">{{ r.text }}</td><td class="small">{{ r.durationSec.toFixed(1) }} 秒</td><td class="small">{{ r.reason }}</td>
                  <td class="small"><template v-if="r.toPackageId"><button class="link" type="button" title="打开这个任务包" @click="drawerId = r.toPackageId">{{ r.toName || `第 ${r.toSeq} 包` }}</button> <span v-if="r.toStatus" :class="PACKAGE_STATUS[r.toStatus]?.tone">{{ PACKAGE_STATUS[r.toStatus]?.label }}</span></template><span v-else class="muted">已删除</span></td>
                  <td class="small">{{ r.createdBy }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>
      </div>
    </div>

    </template>

    <PackageDrawer v-if="drawerId" :key="drawerId" :pkg-id="drawerId" :next-id="nextOf(drawerId)" :targets="pkgs" @close="drawerId = null" @changed="load(); loadExportPreview()" @open="drawerId = $event" />
    <OssUploadDialog v-if="ossDialog" :export-id="ossDialog" @close="ossDialog = null" @started="ossStarted" />
    <SplitDialog v-if="splitTarget" :pkg="splitTarget" @close="splitTarget = null" @done="load(); loadExportPreview()" />
    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="ask = null">
      <input v-if="ask.input" v-model="askInput" class="input" :placeholder="ask.input" autofocus />
      <label v-if="ask.resize" class="row small">每包句数 <input v-model.number="resplitSize" type="number" min="1" max="5000" class="input" style="width: 100px" autofocus /></label>
    </ConfirmDialog>
    </template>
  </div>
</template>

<style scoped>
.back { display: inline-flex; align-items: center; gap: 2px; margin-bottom: 6px; }
h1 .tag { vertical-align: middle; margin-left: 6px; }
.stat.clickable { cursor: pointer; }
.stat.hot { border-color: #fcd34d; background: var(--amber-weak); }
.stat.hot .value { color: var(--amber); }
.stat .value.ok { color: var(--green); }
.nowrap { white-space: nowrap; }
.label-bar { display: flex; align-items: center; gap: 8px; }
.label-bar .grow { flex: 1; }
.warn-text { color: var(--warn, #d97706); }
tr.picked td { background: var(--accent-weak); }
.pkg-name { white-space: nowrap; }
.pkg-name .custom { font-weight: 500; }
.icon-btn { border: 0; background: none; color: var(--faint); padding: 2px 4px; border-radius: 4px; vertical-align: middle; opacity: .35; }
tr:hover .icon-btn { opacity: 1; }
.icon-btn:hover { background: #f3f4f6; color: var(--accent); }
.icon-btn :deep(svg) { width: 14px; height: 14px; }
.loose-groups { padding: 12px 16px; display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; }
.loose-group { border: 1px solid var(--line); border-radius: var(--radius-lg); overflow: hidden; transition: border-color .15s; }
.loose-group.active { border-color: #93c5fd; }
.loose-head { display: flex; align-items: center; gap: 8px; padding: 9px 12px; background: #f9fafb; border-bottom: 1px solid var(--line); cursor: pointer; }
.loose-head :deep(svg) { color: var(--faint); }
.loose-item { display: flex; align-items: flex-start; gap: 10px; padding: 9px 12px; border-top: 1px solid #f3f4f6; cursor: pointer; line-height: 1.5; }
.loose-item:first-of-type { border-top: 0; }
.loose-item input { margin-top: 4px; }
.loose-item:hover { background: #f9fafb; }
.loose-item.picked { background: var(--accent-weak); }
.loose-foot { display: flex; align-items: center; gap: 10px; min-height: 36px; padding: 10px 16px; border-top: 1px solid var(--line); background: #fcfcfd; border-radius: 0 0 var(--radius-lg) var(--radius-lg); }
.loose-foot.on { background: #f5f9ff; }
.loose-foot b { color: var(--accent); font-size: 16px; }
.loose-foot select { width: auto; min-width: 180px; height: 36px; margin: 0; padding: 0 10px; }
.link { border: 0; background: none; color: var(--muted); font-size: 13px; padding: 0; text-decoration: underline; text-underline-offset: 2px; }
.link:hover { color: var(--accent); }
/* 导出交付包 */
.exp-opts { flex-wrap: wrap; gap: 8px 16px; margin: 8px 0; }
.exp-opts .input { height: 30px; padding: 0 8px; margin: 0; font-size: 13px; }
.exp-opts select.input { width: auto; }
.exp-tree { border: 1px solid var(--line); border-radius: 8px; background: #fafafa; padding: 8px 12px; margin-bottom: 10px; line-height: 1.6; overflow-x: auto; white-space: nowrap; }
.push-scope { margin: 8px 0 10px; }
.push-scope > .row { flex-wrap: wrap; gap: 4px 14px; }
.push-table td, .push-table th { padding: 5px 8px; font-size: 13px; }
.push-table tr.muted td { color: var(--muted); }
.push-pkgs td { background: #fafbfc; }
.expander { display: inline-flex; align-items: center; gap: 4px; }
.caret { display: inline-block; width: 12px; color: var(--muted); transition: transform .15s; }
.caret.open { transform: rotate(90deg); }
.push-table td.clickable { cursor: pointer; }
.push-chip { display: inline-flex; align-items: center; gap: 4px; margin: 2px 6px 2px 0; padding: 2px 8px; border: 1px solid var(--line); border-radius: 12px; font-size: 12px; cursor: pointer; }
.push-chip.on { border-color: var(--accent); background: var(--accent-weak); }
.exp-adv { margin: 4px 0 10px; }
.rej-table { max-height: 360px; overflow: auto; border: 1px solid var(--line); border-radius: 8px; }
.rej-table td, .rej-table th { padding: 5px 8px; }
.rej-table tr.muted td { color: var(--muted); }
.seg-tabs { display: inline-flex; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; margin-bottom: 8px; }
.seg-tabs button { border: 0; background: #fff; padding: 5px 12px; font-size: 13px; color: var(--muted); }
.seg-tabs button + button { border-left: 1px solid var(--line); }
.seg-tabs button.on { background: var(--accent-weak); color: var(--accent); font-weight: 600; }
.paste-help { margin: 4px 0 4px 18px; padding: 0; color: var(--muted); }
.paste-help li { margin: 2px 0; }
.rej-h { margin: 12px 0 4px; font-size: 14px; }
.unmatched td { padding: 2px 12px 2px 0; vertical-align: top; }
.exp-adv summary { cursor: pointer; color: var(--muted); font-size: 13px; }
.exp-adv[open] summary { margin-bottom: 6px; }
.exp-list { margin: 4px 0 4px 18px; padding: 0; max-height: 220px; overflow-y: auto; }
.main-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin: 4px 0 14px; }
.main-tabs button { border: 0; background: none; padding: 10px 16px; font-size: 15px; color: var(--muted); border-bottom: 2px solid transparent; margin-bottom: -1px; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.main-tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.main-tabs .cnt { font-size: 12px; color: var(--faint); font-weight: 400; }
.steps { display: flex; gap: 8px; margin: 0 0 12px; padding: 0; list-style: none; counter-reset: st; }
.steps li { flex: 1; display: flex; flex-direction: column; gap: 2px; padding: 8px 12px 8px 40px; border: 1px solid var(--line); border-radius: 8px; position: relative; font-size: 13px; counter-increment: st; }
.steps li::before { content: counter(st); position: absolute; left: 12px; top: 10px; width: 20px; height: 20px; border-radius: 50%; background: var(--accent-weak); color: var(--accent); font-weight: 600; font-size: 12px; display: flex; align-items: center; justify-content: center; }
.steps li span { color: var(--muted); font-size: 12px; }
.sub-pkgs { max-height: 260px; overflow: auto; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
.sub-pkgs th { position: sticky; top: 0; background: #f9fafb; z-index: 1; }
.sub-pkgs td, .sub-pkgs th { padding: 4px 8px; font-size: 12px; }
.sub-pkgs tr.on td { background: var(--accent-weak); }
.issue { margin: 6px 0; }
.issue details { margin-top: 4px; }
.issue summary { cursor: pointer; }
.issue-table { max-height: 240px; overflow: auto; margin-top: 4px; background: #fff; border-radius: 6px; }
.issue-table td, .issue-table th { padding: 4px 8px; }
.rec-h { display: flex; align-items: baseline; gap: 10px; margin: 18px 0 8px; font-size: 14px; }
.help { margin: 0 0 10px; font-size: 13px; }
.help summary { cursor: pointer; color: var(--accent); font-size: 13px; }
.help ul { margin: 6px 0 0 18px; padding: 0; color: var(--ink-2); }
.help.inline { display: inline; margin: 0 0 0 6px; }
.help.inline[open] { display: block; }
</style>
