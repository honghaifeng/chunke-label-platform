<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { M0_TEST_ITEMS, type M0StoredReport } from '@shiyin/shared';
import { api, audioUrl, getAccessCode, setAccessCode } from '../lib/api';

const reports = ref<M0StoredReport[]>([]);
const loading = ref(false);
const error = ref('');
const code = ref(getAccessCode());
const expanded = ref<string | null>(null);
const deviceFilter = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  setAccessCode(code.value);
  try {
    reports.value = await api<M0StoredReport[]>('/api/m0/reports');
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}

const itemLabel = (k: string) => M0_TEST_ITEMS.find((i) => i.key === k)?.label ?? k;
const flag = (v: boolean | null) => (v === null ? '未报告' : v ? '开' : '关');
const flagCls = (v: boolean | null) => (v === null ? 'warn' : v ? 'bad' : 'good');
const triText: Record<string, string> = { yes: '是', no: '否', unsure: '说不准', '': '—' };

/** 按机型汇总成“能力实测表” */
const devices = computed(() => {
  const map = new Map<string, M0StoredReport[]>();
  for (const r of reports.value) {
    const k = r.deviceLabel || '(未填机型)';
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(r);
  }
  return [...map.entries()].map(([label, rs]) => {
    const last = rs[0];
    const avgMs = rs.reduce((a, r) => a + r.processing.total, 0) / rs.length;
    const maxMs = Math.max(...rs.map((r) => r.processing.total));
    const rates = [...new Set(rs.map((r) => r.audio.contextSampleRate))].join('/');
    const anyInterruptDetected = rs.some((r) => r.interruptions.length > 0);
    const interruptTests = rs.filter((r) => r.testItem === 'interrupt');
    const noiseAns = rs.filter((r) => r.subjective.noiseSuppressed).map((r) => triText[r.subjective.noiseSuppressed]);
    const agcAns = rs.filter((r) => r.subjective.volumeLeveled).map((r) => triText[r.subjective.volumeLeveled]);
    const serverOk = rs.filter((r) => r.server.wav && r.server.wav.sampleRate === 16000 && r.server.wav.bitsPerSample === 16 && r.server.wav.channels === 1 && r.server.wav.isPcm).length;
    const mismatch = rs.filter((r) => r.server.mismatches.length).length;
    return {
      label, count: rs.length, ua: last.userAgent, rates,
      ns: last.audio.applied.noiseSuppression, agc: last.audio.applied.autoGainControl, ec: last.audio.applied.echoCancellation,
      avgMs, maxMs, anyInterruptDetected, interruptTests: interruptTests.length,
      interruptCaught: interruptTests.filter((r) => r.interruptions.length > 0).length,
      noiseAns: noiseAns.join('、') || '—', agcAns: agcAns.join('、') || '—',
      formatOk: `${serverOk}/${rs.length}`, mismatch,
      weaknet: rs.filter((r) => r.testItem === 'weaknet').length,
    };
  });
});

const shown = computed(() => (deviceFilter.value ? reports.value.filter((r) => r.deviceLabel === deviceFilter.value) : reports.value));

const fmtTime = (s: string) => new Date(s).toLocaleString('zh-CN', { hour12: false });
const n1 = (v: number) => v.toFixed(1);

onMounted(load);
</script>

<template>
  <div class="results">
    <header>
      <h1>拾音 · M0 真机实测结果</h1>
      <div class="ctl">
        <input v-model="code" placeholder="访问口令" @keyup.enter="load" />
        <button @click="load">{{ loading ? '加载中…' : '刷新' }}</button>
      </div>
    </header>
    <p v-if="error" class="err">{{ error }}</p>

    <h2>能力实测表（按机型汇总）</h2>
    <div class="scroll">
      <table class="grid">
        <thead>
          <tr>
            <th>机型</th><th>条数</th><th>原生采样率</th>
            <th>降噪</th><th>自动增益</th><th>回声消除</th>
            <th>主观：噪声被压</th><th>主观：音量被拉平</th>
            <th>中断测试 / 检出</th><th>处理耗时 均 / 最大</th>
            <th>服务端格式合格</th><th>两端结论不一致</th><th>弱网条数</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in devices" :key="d.label" :class="{ sel: deviceFilter === d.label }" @click="deviceFilter = deviceFilter === d.label ? '' : d.label">
            <td :title="d.ua"><b>{{ d.label }}</b></td>
            <td>{{ d.count }}</td>
            <td>{{ d.rates }}</td>
            <td :class="flagCls(d.ns)">{{ flag(d.ns) }}</td>
            <td :class="flagCls(d.agc)">{{ flag(d.agc) }}</td>
            <td :class="flagCls(d.ec)">{{ flag(d.ec) }}</td>
            <td>{{ d.noiseAns }}</td>
            <td>{{ d.agcAns }}</td>
            <td>{{ d.interruptTests }} / {{ d.interruptCaught }}</td>
            <td>{{ Math.round(d.avgMs) }} / {{ Math.round(d.maxMs) }}ms</td>
            <td>{{ d.formatOk }}</td>
            <td :class="{ bad: d.mismatch }">{{ d.mismatch }}</td>
            <td>{{ d.weaknet }}</td>
          </tr>
          <tr v-if="!devices.length"><td colspan="13" class="empty">还没有实测数据</td></tr>
        </tbody>
      </table>
    </div>
    <p class="note">“降噪/自动增益/回声消除”是浏览器回读值：<span class="good">关</span> = 已按要求关闭，<span class="bad">开</span> = 关不掉，<span class="warn">未报告</span> = 浏览器不告诉我们，需要靠主观判断。点击一行只看该机型的明细。</p>

    <h2>录音明细 <small v-if="deviceFilter">（{{ deviceFilter }}，<a href="#" @click.prevent="deviceFilter = ''">看全部</a>）</small></h2>
    <div class="scroll">
      <table class="grid">
        <thead>
          <tr>
            <th>时间</th><th>测试人</th><th>机型</th><th>测试项</th>
            <th>手机端</th><th>服务端</th><th>有效时长</th><th>首 / 尾留白</th><th>最长停顿</th><th>信噪比</th><th>中断</th><th></th>
          </tr>
        </thead>
        <tbody>
          <template v-for="r in shown" :key="r.id">
            <tr>
              <td>{{ fmtTime(r.clientCreatedAt) }}</td>
              <td>{{ r.tester }}</td>
              <td>{{ r.deviceLabel }}</td>
              <td>{{ itemLabel(r.testItem) }}</td>
              <td :class="r.passed ? 'good' : 'bad'">{{ r.passed ? '通过' : '不通过' }}</td>
              <td :class="r.server.passed ? 'good' : 'bad'">{{ r.server.error ? '解析失败' : r.server.passed ? '通过' : '不通过' }}</td>
              <td>{{ n1(r.final.voiceSec) }}s</td>
              <td>{{ Math.round(r.final.headSilenceMs) }} / {{ Math.round(r.final.tailSilenceMs) }}ms<small v-if="r.final.strict" class="sub">严格 {{ Math.round(r.final.strict.startSec * 1000) }} / {{ Math.round((r.final.durationSec - r.final.strict.endSec) * 1000) }}</small></td>
              <td>{{ Math.round(r.final.longestMidSilenceMs) }}ms</td>
              <td>{{ n1(r.final.snrDb) }}dB</td>
              <td :class="{ warn: r.interruptions.length }">{{ r.interruptions.length || '—' }}</td>
              <td><button class="small" @click="expanded = expanded === r.id ? null : r.id">{{ expanded === r.id ? '收起' : '详情' }}</button></td>
            </tr>
            <tr v-if="expanded === r.id" class="detail">
              <td colspan="12">
                <audio :src="audioUrl(r.id)" controls preload="none" />
                <div class="cols">
                  <div>
                    <h4>机检问题</h4>
                    <p v-if="!r.final.issues.length && !r.interruptions.length">无</p>
                    <p v-for="(i, k) in r.final.issues" :key="k" :class="i.level === 'block' ? 'bad' : 'warn'">{{ i.message }}</p>
                    <p v-for="(i, k) in r.interruptions" :key="'i' + k" class="warn">中断：{{ i }}</p>
                    <h4>服务端复核</h4>
                    <p v-if="r.server.error" class="bad">{{ r.server.error }}</p>
                    <p v-else-if="r.server.wav">{{ r.server.wav.sampleRate }}Hz / {{ r.server.wav.bitsPerSample }}bit / {{ r.server.wav.channels }} 声道 / {{ r.server.wav.isPcm ? 'PCM' : '非PCM' }} / {{ r.server.wav.durationSec.toFixed(3) }}s</p>
                    <p v-for="(m, k) in r.server.mismatches" :key="'m' + k" class="bad">差异：{{ m }}</p>
                    <h4>耗时</h4>
                    <p>重采样 {{ Math.round(r.processing.resample) }}ms · 分析 {{ Math.round(r.processing.analyze) }}ms · 封装 {{ Math.round(r.processing.encode) }}ms</p>
                    <h4>主观与备注</h4>
                    <p>噪声被压：{{ triText[r.subjective.noiseSuppressed] }}；音量被拉平：{{ triText[r.subjective.volumeLeveled] }}</p>
                    <p>{{ r.notes || '（无备注）' }}</p>
                  </div>
                  <div>
                    <h4>浏览器</h4>
                    <p class="mono">{{ r.userAgent }}</p>
                    <p>麦克风：{{ r.audio.trackLabel || '（未报告）' }}；原生 {{ r.audio.contextSampleRate }}Hz；采集 {{ r.audio.capturedSec.toFixed(2) }}s；裁剪起点 {{ r.trimOffsetSec.toFixed(3) }}s</p>
                    <h4>getSettings()</h4>
                    <pre>{{ JSON.stringify(r.audio.settingsRaw, null, 1) }}</pre>
                    <h4>getCapabilities()</h4>
                    <pre>{{ r.audio.capabilitiesRaw ? JSON.stringify(r.audio.capabilitiesRaw, null, 1) : '不支持' }}</pre>
                  </div>
                </div>
              </td>
            </tr>
          </template>
          <tr v-if="!shown.length"><td colspan="12" class="empty">暂无</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.results { max-width: 1400px; margin: 0 auto; padding: 20px 24px 60px; }
header { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
h1 { font-size: 22px; margin: 0; }
h2 { font-size: 16px; margin: 24px 0 8px; }
h2 small { font-weight: 400; color: var(--muted); }
h4 { margin: 10px 0 4px; font-size: 13px; color: var(--muted); }
.ctl { display: flex; gap: 8px; }
.ctl input { padding: 7px 10px; border: 1px solid var(--line); border-radius: 6px; }
.ctl button, .small { padding: 6px 14px; border: 1px solid var(--accent); background: var(--accent); color: #fff; border-radius: 6px; cursor: pointer; }
.small { padding: 3px 10px; font-size: 12px; background: #fff; color: var(--accent); }
.err { color: var(--red); }
.scroll { overflow-x: auto; background: var(--card); border-radius: 10px; box-shadow: var(--shadow); }
.grid { width: 100%; border-collapse: collapse; font-size: 13px; white-space: nowrap; }
.grid th { text-align: left; background: #f3f5f9; color: var(--muted); font-weight: 500; padding: 8px 10px; }
.grid td { padding: 7px 10px; border-top: 1px solid var(--line); font-variant-numeric: tabular-nums; }
.grid tbody tr { cursor: default; }
.grid tr.sel td { background: #eef3ff; }
.empty { text-align: center; color: var(--muted); padding: 24px; }
.good { color: var(--green); }
.bad { color: var(--red); font-weight: 600; }
.warn { color: var(--amber); }
.note { font-size: 12px; color: var(--muted); }
.sub { display: block; font-size: 11px; color: var(--muted); }
.detail td { background: #fafbfd; white-space: normal; }
.detail audio { width: 420px; max-width: 100%; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
.cols p { margin: 2px 0; font-size: 13px; }
.mono, pre { font-family: ui-monospace, Consolas, monospace; font-size: 12px; word-break: break-all; }
pre { background: #fff; border: 1px solid var(--line); padding: 8px; border-radius: 6px; max-height: 220px; overflow: auto; white-space: pre-wrap; }
</style>
