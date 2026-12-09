<script setup lang="ts">
/**
 * 上传交付包到甲方 OSS 的确认弹窗。上传后甲方直接可见，所以：
 * - 先做预检，把要传什么（批次、区县、文件数、大小）、传到哪（完整目录）、OSS 上已有什么（会覆盖哪些）都列出来；
 * - 要勾选“已核对”，有覆盖的还要再勾“确认覆盖”，并手动输入日期分区目录名，才能点上传；
 * - 回车不会触发上传；预检后交付包有变化，服务器会拒绝（文件数对不上）。
 */
import { computed, onMounted, ref } from 'vue';
import { get, post } from '../lib/api';
import { fmtDateTime, fmtHours } from '../lib/types';
import { errMsg } from '../lib/admin/run';
import Icon from './Icon.vue';

interface Preflight {
  exportId: number; batchName: string; createdAt: string; createdBy: string;
  supplier: string; phase: string; dsDate: string; bucket: string; dir: string; url: string;
  counties: Array<{ name: string; dir: string; audio: number; voiceSec: number }>;
  audioCount: number; voiceSec: number; files: number; wavFiles: number; bytes: number;
  remote: {
    existing: number; truncated: boolean; sameSize: number; overwrite: number; newFiles: number; others: number;
    overwriteList: Array<{ name: string; local: number; remote: number }>; othersSample: string[];
  };
  lastUpload: { status: string; finishedAt: string | null; by: string | null } | null;
  confirmWord: string;
}

const props = defineProps<{ exportId: number }>();
const emit = defineEmits<{ close: []; started: [] }>();

const pf = ref<Preflight | null>(null);
const loadError = ref('');
const checked = ref(false);
const overwriteOk = ref(false);
const word = ref('');
const busy = ref(false);
const submitError = ref('');

onMounted(async () => {
  try {
    pf.value = await get<Preflight>(`/api/exports/${props.exportId}/oss-preflight`);
  } catch (e) {
    loadError.value = errMsg(e);
  }
});

const size = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e4 ? `${Math.round(b / 1e3)} KB` : `${b} 字节`);
/** 可能覆盖 OSS 上已有的文件：大小不同的；或者同大小、但这个包以前没传过（多半不是我们传的） */
const mayOverwrite = computed(() => (pf.value ? pf.value.remote.overwrite + (pf.value.lastUpload ? 0 : pf.value.remote.sameSize) : 0));
const canGo = computed(() => !!pf.value && checked.value && (!mayOverwrite.value || overwriteOk.value) && word.value.trim() === pf.value.confirmWord && !busy.value);

async function go() {
  if (!canGo.value || !pf.value) return;
  busy.value = true;
  submitError.value = '';
  try {
    await post(`/api/exports/${props.exportId}/oss-upload`, { confirm: word.value.trim(), files: pf.value.files });
    emit('started');
  } catch (e) {
    submitError.value = errMsg(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <div class="modal-mask">
      <div class="modal oss-dlg" role="dialog" aria-modal="true">
        <div class="head">
          <span class="ic"><Icon name="alert" /></span>
          <div class="grow">
            <div class="title">上传交付包 #{{ exportId }} 到甲方 OSS</div>
            <div class="sub">上传后甲方直接可见、会按此验收。请逐项核对后再上传。</div>
          </div>
          <button class="icon-btn" title="关闭" :disabled="busy" @click="emit('close')"><Icon name="x" /></button>
        </div>

        <div class="body">
          <p v-if="loadError" class="banner bad small">{{ loadError }}</p>
          <p v-else-if="!pf" class="muted small">正在读取交付包和甲方 OSS 目录…</p>
          <template v-else>
            <table class="kv">
              <tr><th>批次</th><td><b>{{ pf.batchName || '—' }}</b></td></tr>
              <tr><th>交付包</th><td>#{{ pf.exportId }} · {{ fmtDateTime(pf.createdAt) }} 由 {{ pf.createdBy }} 生成</td></tr>
              <tr><th>阶段 / 日期分区</th><td><b>{{ pf.phase }}</b> / <b class="mono">ds_{{ pf.dsDate }}</b><span v-if="pf.dsDate.includes('_')" class="tag warn" style="margin-left: 6px">返修第 {{ pf.dsDate.split('_')[1] }} 次提交</span></td></tr>
              <tr><th>区县（{{ pf.counties.length }} 个）</th><td>
                <div v-for="c in pf.counties" :key="c.dir" class="county">{{ c.name }} <span class="muted">{{ c.audio }} 条 · {{ fmtHours(c.voiceSec) }}</span></div>
              </td></tr>
              <tr><th>内容</th><td>{{ pf.files }} 个文件（音频 {{ pf.wavFiles }} 个），共 {{ size(pf.bytes) }}；语音 {{ pf.audioCount }} 条，有效发声 {{ fmtHours(pf.voiceSec) }}</td></tr>
              <tr><th>传到</th><td><code class="target">{{ pf.url }}</code></td></tr>
            </table>

            <div class="remote">
              <div class="rt">甲方 OSS 上这个目录现在</div>
              <div v-if="!pf.remote.existing" class="ok-line">还是空的，{{ pf.files }} 个文件都是新传。</div>
              <template v-else>
                <div>已有 {{ pf.remote.existing }} 个文件<span v-if="pf.remote.truncated">（太多，只比对了前面一部分）</span>：</div>
                <ul>
                  <li>新文件 <b>{{ pf.remote.newFiles }}</b> 个</li>
                  <li v-if="pf.remote.sameSize">和本包同名同大小 <b>{{ pf.remote.sameSize }}</b> 个：上传时再核对校验码，是本系统之前传的同一内容就跳过，否则覆盖</li>
                  <li v-if="pf.remote.others">目录里还有 <b>{{ pf.remote.others }}</b> 个不是本包的文件（之前传的其它区县等），不会动<span class="muted" :title="pf.remote.othersSample.join('\n')">（如 {{ pf.remote.othersSample[0] }}）</span></li>
                </ul>
              </template>
              <div v-if="pf.remote.overwrite" class="warnbox">
                <b>同名但大小不同，将被覆盖 {{ pf.remote.overwrite }} 个：</b>
                <div class="ow">
                  <div v-for="o in pf.remote.overwriteList" :key="o.name" class="mono">{{ o.name }} <span class="muted">（OSS 上 {{ size(o.remote) }} → 本包 {{ size(o.local) }}）</span></div>
                  <div v-if="pf.remote.overwrite > pf.remote.overwriteList.length" class="muted">… 还有 {{ pf.remote.overwrite - pf.remote.overwriteList.length }} 个</div>
                </div>
                <div class="muted small">这些多半是之前手动上传的。省 / 市级的 dataset_info 汇总文件只按本包的区县生成，覆盖后会少掉之前传过的区县，请确认。</div>
              </div>
              <div v-if="pf.lastUpload" class="muted small" style="margin-top: 6px">
                这个包之前上传过：{{ { done: '已完成', failed: '未完成', running: '进行中' }[pf.lastUpload.status] ?? pf.lastUpload.status }}<template v-if="pf.lastUpload.finishedAt"> · {{ fmtDateTime(pf.lastUpload.finishedAt) }}</template><template v-if="pf.lastUpload.by"> · {{ pf.lastUpload.by }}</template>
              </div>
            </div>

            <label class="row chk"><input v-model="checked" type="checkbox" /> 我已核对批次、区县、阶段、日期分区和目标目录</label>
            <label v-if="mayOverwrite" class="row chk bad"><input v-model="overwriteOk" type="checkbox" /> 我确认可以覆盖甲方 OSS 上已有的同名文件（最多 {{ mayOverwrite }} 个）</label>
            <div class="confirm">
              请输入日期分区目录名 <code>{{ pf.confirmWord }}</code> 确认：
              <input v-model="word" class="input mono"  placeholder="在这里手动输入" autocomplete="off" spellcheck="false" style="width: 170px" @paste.prevent />
            </div>
            <p v-if="submitError" class="banner bad small" style="margin: 8px 0 0">{{ submitError }}</p>
          </template>
        </div>

        <div class="modal-foot">
          <button class="btn" :disabled="busy" @click="emit('close')">取消</button>
          <button class="btn danger-solid" :disabled="!canGo" @click="go">{{ busy ? '正在开始…' : '确认上传' }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.oss-dlg { width: min(640px, 100%); max-height: calc(100vh - 40px); display: flex; flex-direction: column; }
.head { display: flex; align-items: flex-start; gap: 12px; padding: 18px 18px 8px; }
.ic { flex: none; width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center; background: var(--red-weak); color: var(--red); }
.title { font-size: 16px; font-weight: 600; line-height: 22px; }
.sub { font-size: 13px; color: var(--red); margin-top: 2px; }
.body { padding: 4px 18px 12px 66px; overflow: auto; font-size: 13px; }
.kv { width: 100%; border-collapse: collapse; }
.kv th { text-align: left; font-weight: normal; color: var(--muted); white-space: nowrap; vertical-align: top; padding: 4px 12px 4px 0; width: 1%; }
.kv td { padding: 4px 0; vertical-align: top; }
.county { line-height: 1.6; }
.target { display: inline-block; word-break: break-all; background: #f3f4f6; padding: 4px 6px; border-radius: 4px; font-size: 12px; }
.remote { margin-top: 10px; padding: 10px 12px; background: #f9fafb; border-radius: 8px; }
.rt { font-weight: 600; margin-bottom: 4px; }
.remote ul { margin: 4px 0 0; padding-left: 18px; }
.ok-line { color: var(--green, #16a34a); }
.warnbox { margin-top: 8px; padding: 8px 10px; border: 1px solid var(--red); border-radius: 6px; background: var(--red-weak); }
.ow { max-height: 140px; overflow: auto; margin: 4px 0; font-size: 12px; }
.chk { margin-top: 12px; gap: 6px; align-items: center; }
.chk.bad { color: var(--red); margin-top: 6px; }
.confirm { margin-top: 10px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.icon-btn { border: 0; background: none; color: var(--faint); padding: 6px; border-radius: 6px; display: grid; place-items: center; }
.modal-foot { padding-top: 8px; padding-bottom: 16px; }
.danger-solid { background: var(--red); border-color: var(--red); color: #fff; }
.danger-solid:disabled { opacity: .45; }
</style>
