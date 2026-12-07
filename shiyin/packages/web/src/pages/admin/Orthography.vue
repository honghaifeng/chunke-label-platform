<script setup lang="ts">
/**
 * 正字表：按方言、区县、关键词查看；审核员可以行内编辑、新增；管理员另外可以导入、导出、删除。
 * 区县写法和甲方文件一致：“省-市-区县”，多个用“；”分隔。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { del, get, patch, post, postForm } from '../../lib/api';
import { auth } from '../../lib/auth';
import { useAsk } from '../../lib/admin/ask';
import { errMsg, run } from '../../lib/admin/run';
import { toast } from '../../lib/toast';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';
import Pager from '../../components/Pager.vue';

interface OrthoCounty { province: string; city: string; county: string }
interface OrthoEntry {
  id: number;
  dialect: string;
  conceptNo: number | null;
  phonetic: string;
  word: string;
  mandarin: string;
  note: string;
  counties: OrthoCounty[];
}
interface CountyOpt extends OrthoCounty { entries: number }
interface Preview {
  token: string;
  filename: string;
  dialect: string;
  rows: number;
  skipped: number;
  concepts: number;
  counties: number;
  badCounties: string[];
  sample: Array<Omit<OrthoEntry, 'id' | 'dialect'> & { countiesText: string }>;
}

const isAdmin = computed(() => auth.user?.role === 'admin');
const SIZE = 50;
const SHOW_COUNTIES = 3;

const items = ref<OrthoEntry[]>([]);
const total = ref(0);
const page = ref(1);
const dialects = ref<string[]>([]);
const dialect = ref('');
const countyOpts = ref<CountyOpt[]>([]);
const county = ref('');
const q = ref('');
const loading = ref(false);
const { ask, busy: askBusy, open: openAsk, confirm: runAsk, cancel: cancelAsk } = useAsk();

const MUNICIPALITIES = ['北京市', '天津市', '上海市', '重庆市'];
/** 规范区县写回甲方写法（与服务端 formatCounty 一致） */
const fmtCounty = (c: OrthoCounty) => `${c.province}-${c.city || (MUNICIPALITIES.includes(c.province) ? c.province : '直辖')}-${c.county}`;
const fmtCounties = (list: OrthoCounty[]) => list.map(fmtCounty).join('；');
const countyKey = (c: OrthoCounty) => `${c.province}|${c.county}`;

async function load() {
  loading.value = true;
  try {
    const [province, c] = county.value ? county.value.split('|') : ['', ''];
    const p = new URLSearchParams({ page: String(page.value), size: String(SIZE) });
    if (dialect.value) p.set('dialect', dialect.value);
    if (province) p.set('province', province);
    if (c) p.set('county', c);
    if (q.value.trim()) p.set('q', q.value.trim());
    const r = await get<{ total: number; page: number; items: OrthoEntry[]; dialects: string[] }>(`/api/orthography?${p}`);
    items.value = r.items;
    total.value = r.total;
    dialects.value = r.dialects;
    // 服务端会把越界页码夹回来
    if (r.page !== page.value) page.value = r.page;
  } catch (err) {
    toast(errMsg(err), 'bad');
  } finally {
    loading.value = false;
  }
}

async function loadCounties() {
  try {
    const p = dialect.value ? `?dialect=${encodeURIComponent(dialect.value)}` : '';
    countyOpts.value = await get<CountyOpt[]>(`/api/orthography/counties${p}`);
    if (county.value && !countyOpts.value.some((c) => countyKey(c) === county.value)) county.value = '';
  } catch (err) {
    toast(errMsg(err), 'bad');
  }
}

/** 下拉按省分组 */
const countyGroups = computed(() => {
  const m = new Map<string, CountyOpt[]>();
  for (const c of countyOpts.value) {
    const list = m.get(c.province);
    if (list) list.push(c);
    else m.set(c.province, [c]);
  }
  return [...m.entries()];
});

/** 筛选条件变了：回到第 1 页再查（页码本来就是 1 时 watch(page) 不会触发，直接查） */
function reload() {
  if (page.value !== 1) page.value = 1;
  else load();
}
let timer: ReturnType<typeof setTimeout> | undefined;
watch(q, () => {
  clearTimeout(timer);
  timer = setTimeout(reload, 300);
});
watch(dialect, async () => {
  await loadCounties();
  reload();
});
watch(county, reload);
watch(page, () => load());

onMounted(async () => {
  await load();
  loadCounties();
});

// ---- 区县展开 ----
const expanded = ref(new Set<number>());
function toggleCounties(id: number) {
  const s = new Set(expanded.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  expanded.value = s;
}

// ---- 行内编辑 / 新增 ----
interface Draft { dialect: string; conceptNo: string; phonetic: string; word: string; mandarin: string; note: string; counties: string }
const editing = ref<number | null>(null);
const draft = ref<Draft>(emptyDraft());
const saving = ref(false);
const showAdd = ref(false);

function emptyDraft(): Draft {
  return { dialect: dialect.value || dialects.value[0] || '', conceptNo: '', phonetic: '', word: '', mandarin: '', note: '', counties: '' };
}
function body(d: Draft) {
  return {
    dialect: d.dialect.trim(),
    conceptNo: d.conceptNo.trim() === '' ? null : d.conceptNo.trim(),
    phonetic: d.phonetic,
    word: d.word,
    mandarin: d.mandarin,
    note: d.note,
    counties: d.counties,
  };
}
function startEdit(e: OrthoEntry) {
  editing.value = e.id;
  draft.value = {
    dialect: e.dialect, conceptNo: e.conceptNo == null ? '' : String(e.conceptNo), phonetic: e.phonetic, word: e.word,
    mandarin: e.mandarin, note: e.note, counties: fmtCounties(e.counties),
  };
}
async function saveEdit(e: OrthoEntry) {
  if (saving.value) return;
  saving.value = true;
  const ok = await run(async () => {
    const r = await patch<OrthoEntry>(`/api/orthography/${e.id}`, body(draft.value));
    Object.assign(e, r);
  }, `已保存“${draft.value.word}”`);
  saving.value = false;
  if (ok) editing.value = null;
}
function onEditKey(ev: KeyboardEvent, e: OrthoEntry) {
  if (ev.isComposing || ev.keyCode === 229) return;
  if (ev.key === 'Enter') saveEdit(e);
  else if (ev.key === 'Escape') editing.value = null;
}
function openAdd() {
  draft.value = emptyDraft();
  showAdd.value = true;
}
async function saveAdd() {
  if (saving.value) return;
  saving.value = true;
  const ok = await run(() => post('/api/orthography', body(draft.value)), `已新增“${draft.value.word}”`);
  saving.value = false;
  if (!ok) return;
  showAdd.value = false;
  if (!dialects.value.includes(draft.value.dialect.trim())) dialect.value = '';
  await Promise.all([load(), loadCounties()]);
}

function askDelete(e: OrthoEntry) {
  openAsk({
    title: '删除这条正字？',
    message: `${e.conceptNo ?? ''} ${e.word}（普通话“${e.mandarin}”），适用 ${e.counties.length} 个区县。删除后审核页不再提示这一条。`,
    okText: '删除',
    danger: true,
    run: async () => {
      await del(`/api/orthography/${e.id}`);
      toast(`已删除“${e.word}”`);
      await Promise.all([load(), loadCounties()]);
    },
  });
}

// ---- 批量导入：一次选多个文件；xlsx 里每个工作表各算一份 ----
interface BatchItem extends Preview { sheet: string; error?: undefined }
interface BatchErr { filename: string; sheet: string; error: string }
const showImport = ref(false);
const files = ref<File[]>([]);
const batch = ref<BatchItem[] | null>(null);
const batchErrs = ref<BatchErr[]>([]);
const importMode = ref<'replace' | 'append'>('replace');
const importBusy = ref(false);
const importErr = ref('');
const sampleOf = ref<string | null>(null);

function openImport() {
  showImport.value = true;
  files.value = [];
  batch.value = null;
  batchErrs.value = [];
  importErr.value = '';
  importMode.value = 'replace';
  sampleOf.value = null;
}
function pickFiles(e: Event) {
  const input = e.target as HTMLInputElement;
  // 追加选择：同名文件以后选的为准
  const add = [...(input.files ?? [])];
  files.value = [...files.value.filter((f) => !add.some((a) => a.name === f.name)), ...add];
  input.value = '';
  importErr.value = '';
}
function removeFile(name: string) {
  files.value = files.value.filter((f) => f.name !== name);
}
async function doPreview() {
  if (!files.value.length) return;
  importBusy.value = true;
  importErr.value = '';
  try {
    const f = new FormData();
    for (const x of files.value) f.append('files', x);
    const r = await postForm<{ items: Array<BatchItem | BatchErr> }>('/api/orthography/import/preview-batch', f, { timeoutMs: 5 * 60_000 });
    batch.value = r.items.filter((x): x is BatchItem => !x.error);
    batchErrs.value = r.items.filter((x): x is BatchErr => !!x.error);
    // 有已存在的方言时默认覆盖，全是新方言时默认追加（效果一样，只是提示不同）
    importMode.value = batch.value.some((x) => dialects.value.includes(x.dialect)) ? 'replace' : 'append';
  } catch (err) {
    importErr.value = errMsg(err);
  } finally {
    importBusy.value = false;
  }
}
const itemKey = (x: { filename: string; sheet: string }) => `${x.filename}#${x.sheet}`;
function dropItem(x: BatchItem) {
  if (batch.value) batch.value = batch.value.filter((y) => y !== x);
}
const batchRows = computed(() => (batch.value ?? []).reduce((s, x) => s + x.rows, 0));
/** 按方言汇总：每个方言导入多少条、覆盖时会删掉现有的 */
const batchDialects = computed(() => {
  const m = new Map<string, number>();
  for (const x of batch.value ?? []) {
    const d = x.dialect.trim();
    if (d) m.set(d, (m.get(d) ?? 0) + x.rows);
  }
  return [...m.entries()].map(([dialect, rows]) => ({ dialect, rows, exists: dialects.value.includes(dialect) }));
});
const batchReady = computed(() => !!batch.value?.length && batch.value.every((x) => x.dialect.trim()));
async function doCommit() {
  if (!batch.value || !batchReady.value) return;
  importBusy.value = true;
  importErr.value = '';
  try {
    const r = await post<{ inserted: number; removed: number; dialects: Array<{ dialect: string }> }>(
      '/api/orthography/import/commit-batch',
      { mode: importMode.value, items: batch.value.map((x) => ({ token: x.token, dialect: x.dialect.trim() })) },
      { timeoutMs: 5 * 60_000 },
    );
    showImport.value = false;
    toast(`已导入 ${r.dialects.length} 个方言共 ${r.inserted} 条${r.removed ? `（覆盖删除原有 ${r.removed} 条）` : ''}`);
    const only = r.dialects.length === 1 ? r.dialects[0].dialect : '';
    if (dialect.value === only) await Promise.all([load(), loadCounties()]);
    else dialect.value = only;
  } catch (err) {
    importErr.value = errMsg(err);
  } finally {
    importBusy.value = false;
  }
}

// ---- 勾选（跨页保留），用于导出所选 ----
const picked = ref(new Set<number>());
function togglePick(id: number) {
  const s = new Set(picked.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  picked.value = s;
}
const pageAllPicked = computed(() => items.value.length > 0 && items.value.every((e) => picked.value.has(e.id)));
function togglePage() {
  const s = new Set(picked.value);
  const all = pageAllPicked.value;
  for (const e of items.value) {
    if (all) s.delete(e.id);
    else s.add(e.id);
  }
  picked.value = s;
}

// ---- 导出：选择范围 ----
type ExportMode = 'filter' | 'picked' | 'custom';
const showExport = ref(false);
const expMode = ref<ExportMode>('filter');
const expDialects = ref<string[]>([]);
const expCounties = ref<string[]>([]);
const expCountyQ = ref('');
const expCountyColumn = ref<'all' | 'selected'>('all');
const expLayout = ref<'sheets' | 'single'>('sheets');
const expAllCounties = ref<CountyOpt[]>([]);
const expCount = ref<{ rows: number; dialects: string[] } | null>(null);
const expBusy = ref(false);
const expErr = ref('');

async function openExport() {
  showExport.value = true;
  expErr.value = '';
  expMode.value = picked.value.size ? 'picked' : 'filter';
  expDialects.value = dialect.value ? [dialect.value] : [...dialects.value];
  expCounties.value = county.value ? [county.value] : [];
  expCountyQ.value = '';
  expCountyColumn.value = 'all';
  try {
    expAllCounties.value = await get<CountyOpt[]>('/api/orthography/counties');
  } catch (err) {
    expErr.value = errMsg(err);
  }
  countExport();
}
/** 当前筛选条件的文字说明 */
const filterDesc = computed(() => {
  const parts = [dialect.value || '全部方言'];
  if (county.value) parts.push(county.value.split('|')[1]);
  else parts.push('全部区县');
  if (q.value.trim()) parts.push(`关键词“${q.value.trim()}”`);
  return parts.join(' · ');
});
function scopeBody() {
  if (expMode.value === 'picked') return { ids: [...picked.value], layout: expLayout.value };
  if (expMode.value === 'filter') {
    return {
      dialects: dialect.value ? [dialect.value] : [],
      counties: county.value ? [county.value] : [],
      q: q.value.trim(),
      countyColumn: county.value ? expCountyColumn.value : 'all',
      layout: expLayout.value,
    };
  }
  return { dialects: expDialects.value, counties: expCounties.value, countyColumn: expCounties.value.length ? expCountyColumn.value : 'all', layout: expLayout.value };
}
const expHasCounty = computed(() => (expMode.value === 'filter' ? !!county.value : expMode.value === 'custom' && expCounties.value.length > 0));
let countTimer: ReturnType<typeof setTimeout> | undefined;
function countExport() {
  clearTimeout(countTimer);
  countTimer = setTimeout(async () => {
    if (expMode.value === 'custom' && !expDialects.value.length) {
      expCount.value = { rows: 0, dialects: [] };
      return;
    }
    try {
      expCount.value = await post<{ rows: number; dialects: string[] }>('/api/orthography/export/prepare', { ...scopeBody(), dryRun: true });
    } catch (err) {
      expErr.value = errMsg(err);
    }
  }, 200);
}
watch([expMode, expDialects, expCounties, expCountyColumn, expLayout], () => showExport.value && countExport(), { deep: true });

const expCountyGroups = computed(() => {
  const kw = expCountyQ.value.trim();
  const m = new Map<string, CountyOpt[]>();
  for (const c of expAllCounties.value) {
    if (kw && !`${c.province}${c.city}${c.county}`.includes(kw)) continue;
    const list = m.get(c.province);
    if (list) list.push(c);
    else m.set(c.province, [c]);
  }
  return [...m.entries()];
});
function toggleProvince(list: CountyOpt[]) {
  const keys = list.map(countyKey);
  const all = keys.every((k) => expCounties.value.includes(k));
  expCounties.value = all ? expCounties.value.filter((k) => !keys.includes(k)) : [...new Set([...expCounties.value, ...keys])];
}
async function doExport() {
  expBusy.value = true;
  expErr.value = '';
  try {
    const r = await post<{ token: string; rows: number; filename: string }>('/api/orthography/export/prepare', scopeBody(), { timeoutMs: 2 * 60_000 });
    // 用链接下载：浏览器按服务端给的文件名保存
    const a = document.createElement('a');
    a.href = `/api/orthography/export/download?token=${encodeURIComponent(r.token)}`;
    a.download = r.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showExport.value = false;
    toast(`已导出 ${r.rows} 条：${r.filename}`);
  } catch (err) {
    expErr.value = errMsg(err);
  } finally {
    expBusy.value = false;
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>正字表</h1>
        <div class="sub">甲方给的方言正字：同一词项在不同区县写法不同。审核页按任务包所在区县提示应该用的正字。区县写法：“省-市-区县”，多个用“；”分隔。</div>
      </div>
      <div class="row">
        <button class="btn" @click="openAdd"><Icon name="edit" /> 新增</button>
        <template v-if="isAdmin">
          <button class="btn" @click="openImport"><Icon name="upload" /> 导入</button>
          <button class="btn primary" @click="openExport"><Icon name="download" /> 导出</button>
        </template>
      </div>
    </div>

    <div class="panel">
      <div class="toolbar">
        <select v-model="dialect" class="input">
          <option value="">全部方言</option>
          <option v-for="d in dialects" :key="d" :value="d">{{ d }}</option>
        </select>
        <select v-model="county" class="input county-sel">
          <option value="">全部区县</option>
          <optgroup v-for="[prov, list] in countyGroups" :key="prov" :label="prov">
            <option v-for="c in list" :key="countyKey(c)" :value="countyKey(c)">{{ c.county }}{{ c.city ? `（${c.city}）` : '' }} · {{ c.entries }} 条</option>
          </optgroup>
        </select>
        <div class="search"><Icon name="search" /><input v-model="q" class="input" placeholder="方言词、普通话、音标、备注" /></div>
        <span class="grow" />
        <span v-if="isAdmin && picked.size" class="small">已勾选 {{ picked.size }} 条 <a href="#" @click.prevent="picked = new Set()">清空</a></span>
        <span class="small muted">共 {{ total }} 条</span>
        <button class="btn sm" :disabled="loading" @click="load"><Icon name="refresh" /> 刷新</button>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead>
            <tr>
              <th v-if="isAdmin" class="chk"><input type="checkbox" :checked="pageAllPicked" title="勾选本页" @change="togglePage" /></th>
              <th style="width: 70px">词项序号</th><th>方言词</th><th>音标</th><th>普通话</th><th>示例备注</th><th>适用区县</th>
              <th v-if="!dialect">方言</th><th style="width: 110px">操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="e in items" :key="e.id">
              <tr v-if="editing === e.id" class="editing">
                <td v-if="isAdmin" class="chk" />
                <td><input v-model="draft.conceptNo" class="input inline num" inputmode="numeric" @keydown="onEditKey($event, e)" /></td>
                <td><input v-model="draft.word" class="input inline" maxlength="100" @keydown="onEditKey($event, e)" /></td>
                <td><input v-model="draft.phonetic" class="input inline" maxlength="200" @keydown="onEditKey($event, e)" /></td>
                <td><input v-model="draft.mandarin" class="input inline" maxlength="100" @keydown="onEditKey($event, e)" /></td>
                <td><input v-model="draft.note" class="input inline" maxlength="500" @keydown="onEditKey($event, e)" /></td>
                <td><textarea v-model="draft.counties" class="input counties-edit" placeholder="湖北省-恩施土家族苗族自治州-巴东县；…" /></td>
                <td v-if="!dialect"><input v-model="draft.dialect" class="input inline" maxlength="50" @keydown="onEditKey($event, e)" /></td>
                <td class="ops">
                  <button class="btn sm primary" :disabled="saving" @click="saveEdit(e)">保存</button>
                  <button class="btn sm" :disabled="saving" @click="editing = null">取消</button>
                </td>
              </tr>
              <tr v-else :class="{ picked: picked.has(e.id) }">
                <td v-if="isAdmin" class="chk"><input type="checkbox" :checked="picked.has(e.id)" @change="togglePick(e.id)" /></td>
                <td class="muted">{{ e.conceptNo ?? '—' }}</td>
                <td><b>{{ e.word }}</b></td>
                <td class="mono small">{{ e.phonetic || '—' }}</td>
                <td>{{ e.mandarin || '—' }}</td>
                <td class="small note">{{ e.note || '—' }}</td>
                <td class="small counties" :title="fmtCounties(e.counties)">
                  <template v-if="!e.counties.length"><span class="muted">—</span></template>
                  <template v-else-if="expanded.has(e.id) || e.counties.length <= SHOW_COUNTIES">
                    <span v-for="c in e.counties" :key="countyKey(c)" class="tag" :title="fmtCounty(c)">{{ c.county }}</span>
                    <a v-if="e.counties.length > SHOW_COUNTIES" href="#" @click.prevent="toggleCounties(e.id)">收起</a>
                  </template>
                  <template v-else>
                    <span v-for="c in e.counties.slice(0, SHOW_COUNTIES)" :key="countyKey(c)" class="tag" :title="fmtCounty(c)">{{ c.county }}</span>
                    <a href="#" @click.prevent="toggleCounties(e.id)">等 {{ e.counties.length }} 个</a>
                  </template>
                </td>
                <td v-if="!dialect" class="small">{{ e.dialect }}</td>
                <td class="ops">
                  <button class="btn sm" @click="startEdit(e)"><Icon name="edit" :size="13" /> 编辑</button>
                  <button v-if="isAdmin" class="btn sm danger" @click="askDelete(e)">删除</button>
                </td>
              </tr>
            </template>
            <tr v-if="!items.length">
              <td :colspan="(dialect ? 7 : 8) + (isAdmin ? 1 : 0)" class="empty">{{ loading ? '加载中…' : dialects.length ? '没有符合条件的条目' : isAdmin ? '还没有正字表，点右上角“导入”上传甲方的 xlsx。' : '还没有正字表。' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="total > SIZE" v-model:page="page" :size="SIZE" :total="total" />
    </div>

    <!-- 新增 -->
    <div v-if="showAdd" class="modal-mask" @click.self="showAdd = false">
      <div class="modal">
        <div class="modal-head">新增正字</div>
        <div class="modal-body">
          <div class="grid2">
            <label class="field">方言<input v-model="draft.dialect" maxlength="50" list="ortho-dialects" placeholder="如：西南官话" /></label>
            <label class="field">词项序号<input v-model="draft.conceptNo" inputmode="numeric" placeholder="可不填" /></label>
            <label class="field">方言词<input v-model="draft.word" maxlength="100" placeholder="如：您儿" /></label>
            <label class="field">普通话<input v-model="draft.mandarin" maxlength="100" placeholder="如：您" /></label>
            <label class="field">完整音标<input v-model="draft.phonetic" maxlength="200" placeholder="如：niər31" /></label>
            <label class="field">示例备注<input v-model="draft.note" maxlength="500" /></label>
          </div>
          <label class="field">适用区县<textarea v-model="draft.counties" rows="3" placeholder="湖北省-恩施土家族苗族自治州-巴东县；重庆市-重庆市-万州区" /></label>
          <datalist id="ortho-dialects"><option v-for="d in dialects" :key="d" :value="d" /></datalist>
        </div>
        <div class="modal-foot">
          <button class="btn" :disabled="saving" @click="showAdd = false">取消</button>
          <button class="btn primary" :disabled="saving || !draft.word.trim() || !draft.dialect.trim()" @click="saveAdd">{{ saving ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>

    <!-- 导入（可多选文件；xlsx 里每个工作表各算一份） -->
    <div v-if="showImport" class="modal-mask" @click.self="!importBusy && (showImport = false)">
      <div class="modal wide">
        <div class="modal-head">导入正字表</div>
        <div class="modal-body">
          <template v-if="!batch">
            <p class="small muted" style="margin-top: 0">
              可以一次选多个 xlsx / csv。表头：<b>词项序号 | 完整音标 | 方言词 | 普通话 | 示例备注 | 区县</b>（顺序不限，“方言字 / 正字 / 方言写法”也认）。<br />
              方言名默认取文件名（“西南官话-合并2.xlsx”→“西南官话”）；一个 xlsx 里有多个工作表时，每个工作表算一份，方言名取工作表名。下一步可以改。
            </p>
            <div class="row" style="flex-wrap: wrap">
              <label class="btn sm"><Icon name="upload" /> {{ files.length ? '继续添加' : '选择文件' }}<input type="file" accept=".xlsx,.csv" multiple hidden @change="pickFiles" /></label>
              <span v-if="files.length" class="small muted">已选 {{ files.length }} 个文件</span>
            </div>
            <ul v-if="files.length" class="file-list">
              <li v-for="f in files" :key="f.name"><span>{{ f.name }}</span><a href="#" class="small" @click.prevent="removeFile(f.name)">移除</a></li>
            </ul>
          </template>
          <template v-else>
            <p v-for="e in batchErrs" :key="itemKey(e)" class="banner bad" style="margin: 0 0 8px">
              {{ e.filename }}{{ e.sheet ? ` · 工作表“${e.sheet}”` : '' }}：{{ e.error }}（不导入）
            </p>
            <p v-if="!batch.length" class="banner bad">没有可以导入的表。</p>
            <div v-else class="table-wrap plan">
              <table class="grid">
                <thead><tr><th>文件 / 工作表</th><th style="width: 150px">方言名</th><th>条目</th><th>词项</th><th>区县</th><th>认不出的区县</th><th /></tr></thead>
                <tbody>
                  <template v-for="x in batch" :key="itemKey(x)">
                    <tr>
                      <td class="small">{{ x.filename }}<span v-if="x.sheet && x.sheet !== 'csv'" class="muted"> · {{ x.sheet }}</span></td>
                      <td><input v-model="x.dialect" class="input inline" maxlength="50" :class="{ 'bad-input': !x.dialect.trim() }" /></td>
                      <td>{{ x.rows }}<span v-if="x.skipped" class="muted small">（跳过空行 {{ x.skipped }}）</span></td>
                      <td>{{ x.concepts }}</td>
                      <td>{{ x.counties }}</td>
                      <td :class="{ bad: x.badCounties.length }" :title="x.badCounties.join('\n')">{{ x.badCounties.length }}</td>
                      <td class="ops">
                        <a href="#" class="small" @click.prevent="sampleOf = sampleOf === itemKey(x) ? null : itemKey(x)">{{ sampleOf === itemKey(x) ? '收起' : '样例' }}</a>
                        <a href="#" class="small" style="margin-left: 8px" @click.prevent="dropItem(x)">不导入</a>
                      </td>
                    </tr>
                    <tr v-if="sampleOf === itemKey(x)" class="sample-row">
                      <td colspan="7">
                        <div v-for="(r, i) in x.sample" :key="i" class="small">
                          {{ r.conceptNo ?? '—' }} · <b>{{ r.word }}</b> {{ r.phonetic }} · 普通话“{{ r.mandarin }}” · {{ r.counties.length }} 个区县：{{ r.counties.slice(0, 3).map((c) => c.county).join('、') }}{{ r.counties.length > 3 ? '…' : '' }}
                        </div>
                        <div v-if="x.badCounties.length" class="small bad">认不出（导入时丢掉，可导入后在表格里改）：{{ x.badCounties.slice(0, 20).join('；') }}{{ x.badCounties.length > 20 ? '…' : '' }}</div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
            <div v-if="batch.length" class="row" style="gap: 16px; margin-top: 10px; flex-wrap: wrap">
              <label class="row small"><input v-model="importMode" type="radio" value="replace" /> 覆盖这些方言（先删掉现有条目）</label>
              <label class="row small"><input v-model="importMode" type="radio" value="append" /> 追加</label>
            </div>
            <p v-if="batch.length" class="small muted" style="margin: 6px 0 0">
              <span v-for="(d, i) in batchDialects" :key="d.dialect">{{ i ? '；' : '' }}<b>{{ d.dialect }}</b> {{ d.rows }} 条<span v-if="importMode === 'replace' && d.exists" class="warn-text">（覆盖现有）</span><span v-else-if="!d.exists">（新方言）</span></span>
            </p>
          </template>
          <p v-if="importErr" class="banner bad" style="margin: 10px 0 0">{{ importErr }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" :disabled="importBusy" @click="showImport = false">取消</button>
          <button v-if="!batch" class="btn primary" :disabled="importBusy || !files.length" @click="doPreview">{{ importBusy ? '解析中…' : '下一步：预览' }}</button>
          <template v-else>
            <button class="btn" :disabled="importBusy" @click="batch = null">重新选择</button>
            <button class="btn primary" :disabled="importBusy || !batchReady" @click="doCommit">
              {{ importBusy ? '导入中…' : `${importMode === 'replace' ? '覆盖导入' : '追加'} ${batch.length} 份共 ${batchRows} 条` }}
            </button>
          </template>
        </div>
      </div>
    </div>

    <!-- 导出：选择范围 -->
    <div v-if="showExport" class="modal-mask" @click.self="!expBusy && (showExport = false)">
      <div class="modal wide">
        <div class="modal-head">导出正字表</div>
        <div class="modal-body">
          <div class="field-title">导出范围</div>
          <label class="row small opt"><input v-model="expMode" type="radio" value="filter" /> 当前筛选结果<span class="muted">（{{ filterDesc }}）</span></label>
          <label class="row small opt" :class="{ muted: !picked.size }"><input v-model="expMode" type="radio" value="picked" :disabled="!picked.size" /> 勾选的 {{ picked.size }} 条<span v-if="!picked.size" class="muted">（先在表格里勾选）</span></label>
          <label class="row small opt"><input v-model="expMode" type="radio" value="custom" /> 自定义：选方言和区县</label>

          <div v-if="expMode === 'custom'" class="custom-box">
            <div class="field-title">方言 <a href="#" class="small" @click.prevent="expDialects = expDialects.length === dialects.length ? [] : [...dialects]">{{ expDialects.length === dialects.length ? '全不选' : '全选' }}</a></div>
            <div class="chips">
              <label v-for="d in dialects" :key="d" class="chip"><input v-model="expDialects" type="checkbox" :value="d" /> {{ d }}</label>
            </div>
            <div class="field-title" style="margin-top: 10px">
              区县<span class="muted small">（不选 = 全部区县；已选 {{ expCounties.length }} 个）</span>
              <a v-if="expCounties.length" href="#" class="small" @click.prevent="expCounties = []">清空</a>
            </div>
            <input v-model="expCountyQ" class="input" placeholder="搜索省、市、区县" style="width: 220px; margin-bottom: 6px" />
            <div class="county-pick">
              <div v-for="[prov, list] in expCountyGroups" :key="prov" class="prov">
                <a href="#" class="prov-name" @click.prevent="toggleProvince(list)">{{ prov }}</a>
                <label v-for="c in list" :key="countyKey(c)" class="chip"><input v-model="expCounties" type="checkbox" :value="countyKey(c)" /> {{ c.county }}</label>
              </div>
              <div v-if="!expCountyGroups.length" class="small muted">没有匹配的区县</div>
            </div>
          </div>

          <template v-if="expHasCounty">
            <div class="field-title" style="margin-top: 12px">区县列</div>
            <label class="row small opt"><input v-model="expCountyColumn" type="radio" value="all" /> 保留每条的全部适用区县</label>
            <label class="row small opt"><input v-model="expCountyColumn" type="radio" value="selected" /> 只写所选区县（给某个区县单独发一份时用）</label>
          </template>
          <template v-if="(expCount?.dialects.length ?? 0) > 1">
            <div class="field-title" style="margin-top: 12px">多个方言</div>
            <label class="row small opt"><input v-model="expLayout" type="radio" value="sheets" /> 每个方言一个工作表（列与甲方文件一致，可直接批量导回）</label>
            <label class="row small opt"><input v-model="expLayout" type="radio" value="single" /> 合成一张表，末尾加“方言”列</label>
          </template>

          <p class="banner" :class="expCount && expCount.rows ? 'ok' : 'warn'" style="margin: 12px 0 0">
            <template v-if="!expCount">计算中…</template>
            <template v-else-if="!expCount.rows">所选范围内没有条目</template>
            <template v-else>将导出 <b>{{ expCount.rows }}</b> 条，{{ expCount.dialects.length }} 个方言：{{ expCount.dialects.join('、') }}</template>
          </p>
          <p v-if="expErr" class="banner bad" style="margin: 10px 0 0">{{ expErr }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" :disabled="expBusy" @click="showExport = false">取消</button>
          <button class="btn primary" :disabled="expBusy || !expCount?.rows" @click="doExport">{{ expBusy ? '生成中…' : '导出 xlsx' }}</button>
        </div>
      </div>
    </div>

    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk" />
  </div>
</template>

<style scoped>
.search { position: relative; display: flex; align-items: center; }
.search svg { position: absolute; left: 9px; color: var(--faint); }
.search .input { padding-left: 30px !important; width: 220px !important; }
.county-sel { max-width: 260px; }
td.note { max-width: 200px; }
td.counties { max-width: 320px; }
td.counties .tag { margin: 0 4px 2px 0; }
td.ops { white-space: nowrap; }
td.ops .btn + .btn { margin-left: 4px; }
.input.inline { height: 28px; margin: 0; width: 100%; min-width: 60px; }
.input.inline.num { width: 64px; min-width: 0; }
.counties-edit { width: 100%; min-width: 260px; min-height: 56px; margin: 0; font-size: 12px; }
tr.editing td { vertical-align: top; background: var(--accent-weak); }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0 12px; }
.modal.wide { width: min(900px, 100%); }
.plan { max-height: 40vh; overflow: auto; }
.sample-counties { white-space: nowrap; }
.stat .value.bad { color: var(--red); }
td.bad, .small.bad { color: var(--red); }
.chk { width: 32px; text-align: center; }
tr.picked td { background: var(--accent-weak); }
.file-list { margin: 8px 0 0; padding-left: 18px; max-height: 30vh; overflow: auto; }
.file-list li { display: flex; gap: 10px; align-items: center; line-height: 1.9; }
.bad-input { border-color: var(--red) !important; }
.sample-row td { background: #fafbfc; }
.warn-text { color: var(--orange, #c2410c); }
.field-title { font-weight: 600; font-size: 13px; margin: 0 0 6px; display: flex; gap: 8px; align-items: baseline; }
.opt { margin: 0 0 6px; gap: 6px; }
.custom-box { margin: 4px 0 0 22px; padding: 10px 12px; border: 1px solid var(--line, #e5e7eb); border-radius: 8px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px 12px; }
.chip { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; white-space: nowrap; }
.county-pick { max-height: 32vh; overflow: auto; }
.prov { display: flex; flex-wrap: wrap; gap: 4px 12px; padding: 4px 0; border-bottom: 1px dashed var(--line, #e5e7eb); }
.prov-name { font-size: 12px; font-weight: 600; min-width: 64px; }
</style>
