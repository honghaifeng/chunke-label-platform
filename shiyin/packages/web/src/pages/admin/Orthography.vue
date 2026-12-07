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

// ---- 导入 ----
const showImport = ref(false);
const file = ref<File | null>(null);
const preview = ref<Preview | null>(null);
const importDialect = ref('');
const importMode = ref<'replace' | 'append'>('replace');
const importBusy = ref(false);
const importErr = ref('');

function openImport() {
  showImport.value = true;
  file.value = null;
  preview.value = null;
  importErr.value = '';
  importMode.value = 'replace';
}
function pickFile(e: Event) {
  file.value = (e.target as HTMLInputElement).files?.[0] ?? null;
  preview.value = null;
  importErr.value = '';
}
async function doPreview() {
  if (!file.value) return;
  importBusy.value = true;
  importErr.value = '';
  try {
    const f = new FormData();
    f.append('file', file.value);
    preview.value = await postForm<Preview>('/api/orthography/import/preview', f, { timeoutMs: 5 * 60_000 });
    importDialect.value = preview.value.dialect;
    importMode.value = dialects.value.includes(preview.value.dialect) ? 'replace' : 'append';
  } catch (err) {
    importErr.value = errMsg(err);
  } finally {
    importBusy.value = false;
  }
}
async function doCommit() {
  if (!preview.value || !importDialect.value.trim()) return;
  importBusy.value = true;
  importErr.value = '';
  try {
    const r = await post<{ dialect: string; inserted: number; removed: number }>(
      '/api/orthography/import/commit',
      { token: preview.value.token, dialect: importDialect.value.trim(), mode: importMode.value },
      { timeoutMs: 5 * 60_000 },
    );
    showImport.value = false;
    toast(`已导入 ${r.inserted} 条${r.removed ? `（覆盖删除原有 ${r.removed} 条）` : ''}`);
    if (dialect.value === r.dialect) {
      await Promise.all([load(), loadCounties()]);
    } else dialect.value = r.dialect;
  } catch (err) {
    importErr.value = errMsg(err);
  } finally {
    importBusy.value = false;
  }
}
const existsDialect = computed(() => dialects.value.includes(importDialect.value.trim()));

const exportUrl = computed(() => `/api/orthography/export${dialect.value ? `?dialect=${encodeURIComponent(dialect.value)}` : ''}`);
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
          <a class="btn primary" :href="exportUrl" download><Icon name="download" /> 导出</a>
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
        <span class="small muted">共 {{ total }} 条</span>
        <button class="btn sm" :disabled="loading" @click="load"><Icon name="refresh" /> 刷新</button>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead>
            <tr>
              <th style="width: 70px">词项序号</th><th>方言词</th><th>音标</th><th>普通话</th><th>示例备注</th><th>适用区县</th>
              <th v-if="!dialect">方言</th><th style="width: 110px">操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="e in items" :key="e.id">
              <tr v-if="editing === e.id" class="editing">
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
              <tr v-else>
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
              <td :colspan="dialect ? 7 : 8" class="empty">{{ loading ? '加载中…' : dialects.length ? '没有符合条件的条目' : isAdmin ? '还没有正字表，点右上角“导入”上传甲方的 xlsx。' : '还没有正字表。' }}</td>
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

    <!-- 导入 -->
    <div v-if="showImport" class="modal-mask" @click.self="!importBusy && (showImport = false)">
      <div class="modal wide">
        <div class="modal-head">导入正字表</div>
        <div class="modal-body">
          <template v-if="!preview">
            <p class="small muted" style="margin-top: 0">
              选择甲方的正字表 xlsx。表头：<b>词项序号 | 完整音标 | 方言词 | 普通话 | 示例备注 | 区县</b>（顺序不限，“方言字 / 正字 / 方言写法”也认）。
              方言名默认取文件名，下一步可以改。
            </p>
            <div class="row">
              <label class="btn sm"><Icon name="upload" /> 选择文件<input type="file" accept=".xlsx,.csv" hidden @change="pickFile" /></label>
              <span v-if="file" class="small">{{ file.name }}</span>
            </div>
          </template>
          <template v-else>
            <div class="stat-row">
              <div class="stat"><div class="label">条目</div><div class="value">{{ preview.rows }}<small>行</small></div></div>
              <div class="stat"><div class="label">词项</div><div class="value">{{ preview.concepts }}<small>个</small></div></div>
              <div class="stat"><div class="label">区县</div><div class="value">{{ preview.counties }}<small>个</small></div></div>
              <div class="stat"><div class="label">认不出的区县写法</div><div class="value" :class="{ bad: preview.badCounties.length }">{{ preview.badCounties.length }}<small>个</small></div></div>
            </div>
            <p v-if="preview.skipped" class="banner warn">有 {{ preview.skipped }} 行方言词为空，已跳过。</p>
            <p v-if="preview.badCounties.length" class="banner bad">
              以下区县写法认不出（应为“省-市-区县”），导入时这些区县会被丢掉，可以导入后在表格里改：<br />
              <span v-for="b in preview.badCounties.slice(0, 30)" :key="b">{{ b }}<br /></span>
              <span v-if="preview.badCounties.length > 30">…还有 {{ preview.badCounties.length - 30 }} 个</span>
            </p>
            <div class="row" style="gap: 16px; margin-bottom: 10px; flex-wrap: wrap">
              <label class="field" style="margin: 0">方言名<input v-model="importDialect" class="input" maxlength="50" style="width: 160px" /></label>
              <label class="row small"><input v-model="importMode" type="radio" value="replace" /> 覆盖该方言<span v-if="existsDialect" class="muted">（先删掉“{{ importDialect.trim() }}”现有全部条目）</span></label>
              <label class="row small"><input v-model="importMode" type="radio" value="append" /> 追加</label>
            </div>
            <div class="table-wrap plan">
              <table class="grid">
                <thead><tr><th>词项序号</th><th>方言词</th><th>音标</th><th>普通话</th><th>示例备注</th><th>区县</th></tr></thead>
                <tbody>
                  <tr v-for="(x, i) in preview.sample" :key="i">
                    <td>{{ x.conceptNo ?? '—' }}</td>
                    <td><b>{{ x.word }}</b></td>
                    <td class="mono small">{{ x.phonetic }}</td>
                    <td>{{ x.mandarin }}</td>
                    <td class="small">{{ x.note }}</td>
                    <td class="small sample-counties" :title="x.countiesText">{{ x.counties.length }} 个：{{ x.counties.slice(0, 3).map((c) => c.county).join('、') }}{{ x.counties.length > 3 ? '…' : '' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
          <p v-if="importErr" class="banner bad" style="margin: 10px 0 0">{{ importErr }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" :disabled="importBusy" @click="showImport = false">取消</button>
          <button v-if="!preview" class="btn primary" :disabled="importBusy || !file" @click="doPreview">{{ importBusy ? '解析中…' : '下一步：预览' }}</button>
          <template v-else>
            <button class="btn" :disabled="importBusy" @click="preview = null">重新选择</button>
            <button class="btn primary" :disabled="importBusy || !importDialect.trim()" @click="doCommit">
              {{ importBusy ? '导入中…' : importMode === 'replace' ? `覆盖导入 ${preview.rows} 条` : `追加 ${preview.rows} 条` }}
            </button>
          </template>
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
</style>
