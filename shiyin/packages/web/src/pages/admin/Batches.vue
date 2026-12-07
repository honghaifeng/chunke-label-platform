<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { get, post, postForm } from '../../lib/api';
import { BATCH_STATUS, durParts, fmtHours } from '../../lib/types';
import Icon from '../../components/Icon.vue';

interface Batch {
  id: number; name: string; phase: string; status: 'draft' | 'published' | 'closed'; packageSize: number; createdAt: string;
  packages: number; open: number; claimed: number; submitted: number; approved: number; regions: number; sentences: number; recorded: number; durationSec: number; voiceSec: number;
}
interface Preview {
  token: string; suggestedName: string; errors: string[]; ignored: number;
  counties: Array<{
    file: string; province: string; city: string; county: string; language: string; dir: string; sentences: number; duplicates: number; sample: string;
    existing: number; existingBatches: string[]; area: string; withRef: number;
  }>;
}

const router = useRouter();
const batches = ref<Batch[]>([]);
const error = ref('');
const showImport = ref(false);
const pre = ref<Preview | null>(null);
const name = ref('');
const phase = ref<'试录' | '正式'>('正式');
const size = ref(100);
const busy = ref(false);
const importError = ref('');

const totals = computed(() => ({
  batches: batches.value.length,
  sentences: batches.value.reduce((a, b) => a + b.sentences, 0),
  recorded: batches.value.reduce((a, b) => a + b.recorded, 0),
  duration: batches.value.reduce((a, b) => a + b.durationSec, 0),
}));

async function load() {
  try {
    batches.value = await get<Batch[]>('/api/batches');
  } catch (err) {
    error.value = (err as Error).message;
  }
}
onMounted(load);

function openImport() {
  showImport.value = true;
  pre.value = null;
  importError.value = '';
}

async function pick(e: Event) {
  const files = Array.from((e.target as HTMLInputElement).files ?? []);
  if (!files.length) return;
  importError.value = '';
  busy.value = true;
  try {
    const f = new FormData();
    // 只传需要的：jsonl、zip，以及区县目录里的 xlsx（读每句的参考时长）
    const useful = files.filter((x) => /\.(jsonl|xlsx|zip|7z|rar)$/i.test(x.name));
    for (const x of useful) f.append('files', x, x.name);
    f.append('paths', JSON.stringify(useful.map((x) => (x as File & { webkitRelativePath?: string }).webkitRelativePath || x.name)));
    if (!useful.length) throw new Error('所选内容里没有 *_metadata.jsonl，请选甲方需求包的文件夹');
    pre.value = await postForm<Preview>('/api/batches/import/preview', f, { timeoutMs: 10 * 60_000 });
    name.value = pre.value.suggestedName;
    // 默认正式；只有文件夹名写明“试录”时才选试录
    phase.value = /试录/.test(name.value) ? '试录' : '正式';
  } catch (err) {
    importError.value = (err as Error).message;
  } finally {
    busy.value = false;
    (e.target as HTMLInputElement).value = '';
  }
}

/** 去掉以前批次导入过的句子后，真正会导入的句数 */
const fresh = (c: Preview['counties'][number]) => c.sentences - c.existing;
const freshTotal = computed(() => pre.value?.counties.reduce((a, c) => a + fresh(c), 0) ?? 0);
const existingTotal = computed(() => pre.value?.counties.reduce((a, c) => a + c.existing, 0) ?? 0);
const existingBatches = computed(() => [...new Set(pre.value?.counties.flatMap((c) => c.existingBatches) ?? [])]);
/** 每包句数要是 1～1000 的整数（服务端同样校验），预览时就提示，不等点导入才报错 */
const sizeOk = computed(() => Number.isInteger(size.value) && size.value >= 1 && size.value <= 1000);
const pkgCount = (n: number) => Math.ceil(n / Math.max(1, size.value || 100));
const splitText = (n: number) => {
  const s = Math.max(1, size.value || 100);
  const full = Math.floor(n / s);
  const rest = n % s;
  return [full ? `${full} 个 ${s} 句` : '', rest ? `1 个 ${rest} 句` : ''].filter(Boolean).join(' + ');
};

async function commit() {
  if (!pre.value) return;
  busy.value = true;
  importError.value = '';
  try {
    const r = await post<{ id: number }>('/api/batches/import/commit', { token: pre.value.token, name: name.value, phase: phase.value, packageSize: size.value }, { timeoutMs: 10 * 60_000 });
    showImport.value = false;
    await router.push(`/admin/batches/${r.id}`);
  } catch (err) {
    importError.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
</script>

<template>
  <div>
    <div class="page-head">
      <div><h1>需求批次</h1><div class="sub">导入阿里需求包，按区县每 100 句切成任务包，发布后由对应区县的兼职抢单录音</div></div>
      <button class="btn primary" @click="openImport"><Icon name="upload" /> 导入需求包</button>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>

    <div class="stat-row">
      <div class="stat"><div class="label">批次</div><div class="value">{{ totals.batches }}</div></div>
      <div class="stat"><div class="label">句子总数</div><div class="value">{{ totals.sentences }}</div></div>
      <div class="stat"><div class="label">已录</div><div class="value">{{ totals.recorded }}<small>句</small></div></div>
      <div class="stat"><div class="label">累计录音时长</div><div class="value">{{ durParts(totals.duration)[0] }}<small>{{ durParts(totals.duration)[1] }}</small></div></div>
    </div>

    <div class="panel">
      <div class="panel-head"><b>批次列表</b><button class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button></div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>批次</th><th>阶段</th><th>状态</th><th>区县</th><th>任务包</th><th>录制进度</th><th>录音时长</th><th>导入时间</th><th></th></tr></thead>
          <tbody>
            <tr v-for="b in batches" :key="b.id" class="clickable" @click="router.push(`/admin/batches/${b.id}`)">
              <td><b>{{ b.name }}</b></td>
              <td>{{ b.phase }}</td>
              <td><span class="tag" :class="BATCH_STATUS[b.status].tone">{{ BATCH_STATUS[b.status].label }}</span></td>
              <td>{{ b.regions }}</td>
              <td>
                <div class="pk">
                  <span title="待领取" class="cyan">待领 {{ b.open }}</span><span title="录制中" class="blue">录制 {{ b.claimed }}</span>
                  <span title="待审核" :class="{ amber: b.submitted }">待审 {{ b.submitted }}</span><span title="已通过" class="green">通过 {{ b.approved }}</span>
                </div>
              </td>
              <td style="min-width: 160px">
                <div class="row"><div class="progress grow"><div :style="{ width: `${pct(b.recorded, b.sentences)}%` }" /></div><span class="small">{{ b.recorded }}/{{ b.sentences }}</span></div>
              </td>
              <td>{{ fmtHours(b.durationSec) }}</td>
              <td class="small muted">{{ new Date(b.createdAt).toLocaleDateString('zh-CN') }}</td>
              <td><Icon name="chevron" /></td>
            </tr>
            <tr v-if="!batches.length"><td colspan="9" class="empty">还没有批次，点右上角“导入需求包”</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="showImport" class="modal-mask" @click.self="showImport = false">
      <div class="modal" style="width: min(760px, 100%)">
        <div class="modal-head">导入需求包</div>
        <div class="modal-body">
          <p class="small muted" style="margin-top: 0">
            选择甲方需求包解压后的<b>整个文件夹</b>（如“试录-春客11-16”），或打包成 zip。系统读取每个区县的 <span class="mono">*_metadata.jsonl</span>，目录名、拼音沿用甲方的；7z 请先解压。
          </p>
          <div class="row">
            <label class="btn"><Icon name="upload" /> 选择文件夹<input type="file" webkitdirectory multiple hidden @change="pick" /></label>
            <label class="btn">选择 zip / jsonl<input type="file" accept=".zip,.jsonl,.xlsx" multiple hidden @change="pick" /></label>
            <span v-if="busy" class="small muted">读取中…</span>
          </div>

          <template v-if="pre">
            <div class="opts">
              <label class="field">批次名称<input v-model.trim="name" /></label>
              <label class="field">阶段<select v-model="phase"><option>试录</option><option>正式</option></select></label>
              <label class="field">每包句数<input v-model.number="size" type="number" min="1" max="1000" step="1" :class="{ invalid: !sizeOk }" /><span v-if="!sizeOk" class="error small">请填 1～1000 的整数</span></label>
            </div>
            <div class="table-wrap">
              <table class="grid">
                <thead><tr><th>区县</th><th>片区</th><th>方言</th><th>目录（甲方）</th><th>句子</th><th>参考时长</th><th>以前导入过</th><th>切成任务包</th></tr></thead>
                <tbody>
                  <tr v-for="c in pre.counties" :key="c.file">
                    <td><b>{{ c.province }}{{ c.city }}{{ c.county }}</b><div class="small muted">{{ c.sample }}</div></td>
                    <td><span v-if="c.area" class="tag blue">{{ c.area }}</span><RouterLink v-else to="/admin/regions" class="tag warn" title="导出前在“区县与片区”里配置">未配置</RouterLink></td>
                    <td>{{ c.language }}</td>
                    <td class="mono small">{{ c.dir }}</td>
                    <td>{{ c.sentences }}<span v-if="c.duplicates" class="warn small">（包内去重 {{ c.duplicates }}）</span></td>
                    <td :class="c.withRef === c.sentences ? 'ok' : c.withRef ? 'warn' : 'muted'" title="有 xlsx 用里面的预估时长；没有的按甲方规则（普通话汉字数 × 0.25 秒）计算">{{ c.withRef === c.sentences ? '全部有' : c.withRef ? `${c.withRef} 句有` : '无' }}</td>
                    <td :class="c.existing ? 'warn' : 'muted'">{{ c.existing ? `${c.existing} 句，跳过` : '—' }}</td>
                    <td>
                      <template v-if="fresh(c)">{{ pkgCount(fresh(c)) }} 个<div class="small muted">{{ splitText(fresh(c)) }}</div></template>
                      <span v-else class="muted">不导入</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-if="existingTotal" class="banner" :class="freshTotal ? 'warn' : 'bad'" style="margin: 10px 0 0">
              有 {{ existingTotal }} 句以前已经导入过（批次：{{ existingBatches.join('、') }}），同一区县重复的句子会跳过（甲方规定重复文本判无效）。
              <template v-if="!freshTotal"><br /><b>这个需求包没有新句子，不能导入。</b>如果确实要重新导入，请先在原批次详情里删除原批次（没有录音的批次才能删）。</template>
            </p>
            <p v-if="freshTotal" class="small" style="margin-bottom: 0">
              将导入 {{ pre.counties.filter((c) => fresh(c)).length }} 个区县、{{ freshTotal }} 句，切成 {{ pre.counties.reduce((a, c) => a + (fresh(c) ? pkgCount(fresh(c)) : 0), 0) }} 个任务包。导入后是“未发布”状态，确认无误再发布。
            </p>
            <p v-for="e in pre.errors" :key="e" class="warn small">{{ e }}</p>
          </template>
          <p v-if="importError" class="error">{{ importError }}</p>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="showImport = false">取消</button>
          <button class="btn primary" :disabled="busy || !pre || !freshTotal || !name || !sizeOk" @click="commit">确认导入</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pk { display: flex; gap: 10px; font-size: 12px; color: var(--muted); white-space: nowrap; }
.pk .cyan { color: #0e7490; }
.pk .blue { color: var(--accent); }
.pk .amber { color: var(--amber); font-weight: 600; }
.pk .green { color: var(--green); }
.opts { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 0 12px; margin-top: 14px; }
</style>
