<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { get, patch, post, postForm } from '../../lib/api';
import { useClientPage } from '../../lib/admin/page';
import Icon from '../../components/Icon.vue';
import Pager from '../../components/Pager.vue';

interface Region { id: number; province: string; city: string; county: string; dialect: string; area: string; batches: string | null; sentences: number }
interface PlanRow {
  line: number; province: string; city: string; county: string; dialect: string; area: string;
  action: 'update' | 'same' | 'create' | 'ambiguous'; regionId: number | null; oldArea: string; note: string;
}

const regions = ref<Region[]>([]);
const error = ref('');
const msg = ref('');
const q = ref('');
const onlyMissing = ref(false);
const PAGE = 50;

async function load() {
  try {
    regions.value = await get<Region[]>('/api/regions/areas');
  } catch (err) {
    error.value = (err as Error).message;
  }
}
onMounted(load);

const shown = computed(() => {
  const k = q.value.trim();
  return regions.value.filter((g) =>
    (!onlyMissing.value || !g.area)
    && (!k || `${g.province}${g.city}${g.county}${g.dialect}${g.area}${g.batches ?? ''}`.includes(k)));
});
const { page, paged } = useClientPage(() => shown.value, PAGE);
watch([q, onlyMissing], () => (page.value = 1));
const missing = computed(() => regions.value.filter((g) => !g.area).length);
/** 已经有句子（导入过需求包）但还没配片区的区县：导出时 area 会是空的 */
const missingUsed = computed(() => regions.value.filter((g) => !g.area && g.sentences > 0).length);

// ---- 单个修改 ----
const editing = ref<number | null>(null);
const draft = ref('');
function startEdit(g: Region) {
  editing.value = g.id;
  draft.value = g.area;
}
/** 行内编辑按回车保存：中文输入法选词上屏的那次回车（isComposing / keyCode 229）不算 */
function onEditEnter(e: KeyboardEvent, g: Region) {
  if (e.isComposing || e.keyCode === 229) return;
  void saveEdit(g);
}
async function saveEdit(g: Region) {
  const v = draft.value.trim();
  editing.value = null;
  if (v === g.area) return;
  try {
    await patch(`/api/regions/${g.id}`, { area: v });
    g.area = v;
    msg.value = `${g.county} 的片区已改为“${v || '（空）'}”`;
  } catch (err) {
    error.value = (err as Error).message;
  }
}

// ---- 批量导入 ----
const showImport = ref(false);
const text = ref('');
const file = ref<File | null>(null);
const plan = ref<{ rows: PlanRow[]; errors: string[] } | null>(null);
const busy = ref(false);
const importErr = ref('');
const ACTION: Record<PlanRow['action'], { label: string; cls: string }> = {
  update: { label: '修改片区', cls: 'blue' },
  same: { label: '无变化', cls: '' },
  create: { label: '新区县', cls: 'warn' },
  ambiguous: { label: '跳过', cls: 'bad' },
};
const counts = computed(() => {
  const c = { update: 0, same: 0, create: 0, ambiguous: 0 };
  for (const r of plan.value?.rows ?? []) c[r.action]++;
  return c;
});
const willSave = computed(() => counts.value.update + counts.value.create);

function openImport() {
  showImport.value = true;
  text.value = '';
  file.value = null;
  plan.value = null;
  importErr.value = '';
}
function pickFile(e: Event) {
  file.value = (e.target as HTMLInputElement).files?.[0] ?? null;
  plan.value = null;
}
async function preview() {
  busy.value = true;
  importErr.value = '';
  try {
    if (file.value) {
      const f = new FormData();
      f.append('file', file.value);
      plan.value = await postForm('/api/regions/areas/preview', f, { timeoutMs: 5 * 60_000 });
    } else {
      plan.value = await post('/api/regions/areas/preview', { text: text.value });
    }
  } catch (err) {
    importErr.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}
async function apply() {
  if (!plan.value) return;
  busy.value = true;
  try {
    const rows = plan.value.rows.filter((r) => r.action === 'update' || r.action === 'create');
    const n = await post<{ updated: number; created: number }>('/api/regions/areas/apply', { rows });
    showImport.value = false;
    msg.value = `已保存：修改 ${n.updated} 个区县的片区，新增 ${n.created} 个区县。`;
    await load();
  } catch (err) {
    importErr.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>区县与片区</h1>
        <div class="sub">甲方需求包里的 <code>area</code>（片区）是空的，导出语音包时按这里的配置填写。区县在导入需求包时自动建立，也可以先在这里配好片区，以后导入时自动用上。</div>
      </div>
      <button class="btn primary" @click="openImport"><Icon name="upload" /> 批量配置片区</button>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>
    <p v-if="msg" class="banner ok">{{ msg }}</p>
    <p v-if="missingUsed" class="banner warn">
      有 {{ missingUsed }} 个已导入需求的区县还没配置片区，导出时这些区县的 area 会是空的。
      <a href="#" @click.prevent="onlyMissing = true">只看未配置</a>
    </p>

    <div class="stat-row">
      <div class="stat"><div class="label">区县</div><div class="value">{{ regions.length }}<small>个</small></div></div>
      <div class="stat"><div class="label">已配置片区</div><div class="value">{{ regions.length - missing }}<small>个</small></div></div>
      <div class="stat"><div class="label">未配置</div><div class="value" :class="{ warn: missing }">{{ missing }}<small>个</small></div></div>
    </div>

    <div class="panel">
      <div class="toolbar">
        <div class="search"><Icon name="search" /><input v-model="q" class="input" placeholder="省、市、区县、方言、片区、批次" /></div>
        <label class="small row" style="gap: 4px"><input v-model="onlyMissing" type="checkbox" /> 只看未配置</label>
        <span class="grow" />
        <button class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>省</th><th>市</th><th>区县</th><th>方言</th><th style="width: 220px">片区</th><th>需求批次</th><th>句子</th></tr></thead>
          <tbody>
            <tr v-for="g in paged" :key="g.id">
              <td>{{ g.province }}</td>
              <td>{{ g.city || '—' }}</td>
              <td><b>{{ g.county }}</b></td>
              <td>{{ g.dialect || '—' }}</td>
              <td>
                <div v-if="editing === g.id" class="row" style="gap: 4px">
                  <input v-model="draft" class="input inline" maxlength="30" placeholder="如：湖广片" autofocus @keydown.enter="onEditEnter($event, g)" @keydown.esc="!$event.isComposing && (editing = null)" />
                  <button class="btn sm primary" @click="saveEdit(g)">保存</button>
                  <button class="btn sm" @click="editing = null">取消</button>
                </div>
                <button v-else class="area-cell" title="点击修改" @click="startEdit(g)">
                  <span v-if="g.area" class="tag blue">{{ g.area }}</span>
                  <span v-else class="tag warn">未配置</span>
                  <Icon name="edit" :size="13" />
                </button>
              </td>
              <td class="small">{{ g.batches || '—' }}</td>
              <td>{{ g.sentences || '—' }}</td>
            </tr>
            <tr v-if="!paged.length"><td colspan="7" class="empty">{{ regions.length ? '没有符合条件的区县' : '还没有区县。导入需求包，或点右上角“批量配置片区”。' }}</td></tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="shown.length > PAGE" v-model:page="page" :size="PAGE" :total="shown.length" />
    </div>

    <div v-if="showImport" class="modal-mask" @click.self="showImport = false">
      <div class="modal wide">
        <div class="modal-head">批量配置片区</div>
        <div class="modal-body">
          <template v-if="!plan">
            <p class="small muted" style="margin-top: 0">
              从 Excel 里选中表格（带不带表头都行）复制，粘贴到下面；或者选择 xlsx / csv 文件。
              列的顺序：<b>项目、省、市、区县、方言、片区</b>（带表头时按表头认列，“项目”列可以没有）。
            </p>
            <textarea v-model="text" class="input paste" :disabled="!!file" placeholder="春客	湖北省	十堰市	竹溪县	西南官话	湖广片&#10;春客	湖北省	宜昌市	五峰土家族自治县	西南官话	湖广片" />
            <div class="row" style="margin-top: 10px">
              <label class="btn sm"><Icon name="upload" /> 选择文件<input type="file" accept=".xlsx,.csv" hidden @change="pickFile" /></label>
              <span v-if="file" class="small">{{ file.name }} <a href="#" @click.prevent="file = null">不用文件</a></span>
            </div>
          </template>
          <template v-else>
            <p class="row small" style="margin-top: 0; gap: 12px">
              <span>共 {{ plan.rows.length }} 行</span>
              <span class="tag blue">修改片区 {{ counts.update }}</span>
              <span class="tag warn">新区县 {{ counts.create }}</span>
              <span class="tag">无变化 {{ counts.same }}</span>
              <span v-if="counts.ambiguous" class="tag bad">跳过 {{ counts.ambiguous }}</span>
            </p>
            <p v-if="plan.errors.length" class="banner bad">
              以下行没有读进来：<br /><span v-for="e in plan.errors.slice(0, 20)" :key="e">{{ e }}<br /></span>
              <span v-if="plan.errors.length > 20">…还有 {{ plan.errors.length - 20 }} 条</span>
            </p>
            <div class="table-wrap plan">
              <table class="grid">
                <thead><tr><th>行</th><th>省</th><th>市</th><th>区县</th><th>方言</th><th>片区</th><th>处理</th></tr></thead>
                <tbody>
                  <tr v-for="r in plan.rows" :key="r.line">
                    <td class="muted">{{ r.line }}</td>
                    <td>{{ r.province }}</td>
                    <td>{{ r.city || '—' }}</td>
                    <td>{{ r.county }}</td>
                    <td>{{ r.dialect || '—' }}</td>
                    <td>
                      <template v-if="r.action === 'update' && r.oldArea"><s class="muted">{{ r.oldArea }}</s> → </template>
                      <b>{{ r.area || '（空）' }}</b>
                    </td>
                    <td><span class="tag" :class="ACTION[r.action].cls" :title="r.note">{{ ACTION[r.action].label }}</span><div v-if="r.note" class="small muted note">{{ r.note }}</div></td>
                  </tr>
                  <tr v-if="!plan.rows.length"><td colspan="7" class="empty">没有可用的行</td></tr>
                </tbody>
              </table>
            </div>
          </template>
          <p v-if="importErr" class="banner bad" style="margin: 10px 0 0">{{ importErr }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="showImport = false">取消</button>
          <template v-if="!plan">
            <button class="btn primary" :disabled="busy || (!file && !text.trim())" @click="preview">下一步：预览</button>
          </template>
          <template v-else>
            <button class="btn" :disabled="busy" @click="plan = null">返回修改</button>
            <button class="btn primary" :disabled="busy || !willSave" @click="apply">确认保存（{{ willSave }} 个区县）</button>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
table.grid td, table.grid th { white-space: nowrap; }
.stat .value.warn { color: var(--amber); }
.search { position: relative; display: flex; align-items: center; }
.search svg { position: absolute; left: 9px; color: var(--faint); }
.search .input { padding-left: 30px !important; width: 240px !important; }
.area-cell { display: inline-flex; align-items: center; gap: 6px; border: 0; background: none; padding: 2px 0; color: var(--faint); cursor: pointer; }
.area-cell:hover { color: var(--accent); }
.input.inline { width: 120px; height: 28px; margin: 0; }
.modal.wide { width: min(860px, 100%); }
.paste { width: 100%; min-height: 180px; font-family: var(--mono, monospace); font-size: 13px; white-space: pre; }
.plan { max-height: 50vh; overflow: auto; }
.note { white-space: normal; max-width: 220px; }
</style>
