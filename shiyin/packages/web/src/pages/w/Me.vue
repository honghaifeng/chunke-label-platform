<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { get, patch } from '../../lib/api';
import { logout } from '../../lib/auth';
import { fmtDateTime, fmtHours, GENDER_LABEL } from '../../lib/types';
import Icon from '../../components/Icon.vue';
import RegionPicker, { type Place } from '../../components/RegionPicker.vue';

interface Me {
  displayName: string; phone: string; gender: string; age: number; occupation: string; orgName: string | null; geoEnabled: boolean;
  homeProvince: string; homeCity: string; homeCounty: string; stats: { recordings: number; settledSec: number; reviewSec: number; activeSec: number; forced: number; approvedPackages: number };
  /** 甲方退回的句子（录音作废，时长已扣除） */
  clientRejected?: Array<{ audioId: string; text: string; durationSec: number; reason: string; createdAt: string; batchName: string; county: string | null }>;
}

const router = useRouter();
const me = ref<Me | null>(null);
const place = ref<Place>({ province: '', city: '', county: '', source: 'manual' });
const editing = ref(false);
const msg = ref('');
const loadError = ref('');
const loading = ref(false);
/** 甲方退回默认只列最近 5 句 */
const rejAll = ref(false);

async function load() {
  loadError.value = '';
  loading.value = true;
  try {
    me.value = await get<Me>('/api/w/me');
    place.value = { province: me.value.homeProvince, city: me.value.homeCity, county: me.value.homeCounty, source: 'manual' };
  } catch (err) {
    loadError.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function saveHome() {
  msg.value = '';
  try {
    await patch('/api/w/me/home', { homeProvince: place.value.province, homeCity: place.value.city, homeCounty: place.value.county, locSource: place.value.source });
    editing.value = false;
    await load();
    msg.value = '已保存';
  } catch (err) {
    msg.value = (err as Error).message;
  }
}
async function out() {
  // 还有没传完的录音时 logout 会先确认，取消就不退出
  if (!(await logout())) return;
  await router.replace('/login');
}
</script>

<template>
  <div class="page">
    <div class="top"><RouterLink class="back" to="/w"><Icon name="back" /> 任务</RouterLink></div>
    <div v-if="loadError && !me" class="card">
      <p class="bad" style="margin: 0 0 10px">加载失败：{{ loadError }}</p>
      <button class="btn primary block" :disabled="loading" @click="load">{{ loading ? '加载中…' : '重试' }}</button>
      <button class="btn block" style="margin-top: 8px" @click="out">退出登录</button>
    </div>
    <p v-else-if="!me" class="muted small">加载中…</p>
    <template v-if="me">
      <div class="card">
        <div class="row between"><b style="font-size: 17px">{{ me.displayName }}</b><span v-if="me.orgName" class="tag blue">{{ me.orgName }}</span></div>
        <div class="muted small" style="margin-top: 4px">{{ me.phone }} · {{ GENDER_LABEL[me.gender] }} · {{ me.age }} 岁 · {{ me.occupation }}</div>
        <div class="nums">
          <div><span class="v ok">{{ fmtHours(me.stats.settledSec) }}</span><span class="l">实际时长</span></div>
          <div><span class="v">{{ fmtHours(me.stats.reviewSec) }}</span><span class="l">待审核</span></div>
          <div><span class="v">{{ fmtHours(me.stats.activeSec) }}</span><span class="l">录制中</span></div>
          <div><span class="v">{{ me.stats.approvedPackages }}</span><span class="l">通过的任务包</span></div>
          <div><span class="v">{{ me.stats.recordings }}</span><span class="l">有效条数</span></div>
          <div><span class="v">{{ me.stats.forced }}</span><span class="l">强制提交</span></div>
        </div>
      </div>
      <div v-if="me.clientRejected?.length" class="card">
        <b>甲方退回 {{ me.clientRejected.length }} 句</b>
        <div class="muted small" style="margin: 4px 0 8px">甲方验收没通过的句子，录音已作废，共 {{ fmtHours(me.clientRejected.reduce((a, r) => a + r.durationSec, 0)) }} 已从实际时长里扣除。</div>
        <div v-for="(r, i) in (rejAll ? me.clientRejected : me.clientRejected.slice(0, 5))" :key="i" class="rej">
          <div>{{ r.text }}</div>
          <div class="muted small">{{ fmtDateTime(r.createdAt) }} · {{ r.durationSec.toFixed(1) }} 秒 · {{ r.reason }}</div>
        </div>
        <button v-if="me.clientRejected.length > 5" class="btn sm block" style="margin-top: 8px" @click="rejAll = !rejAll">{{ rejAll ? '收起' : `展开全部 ${me.clientRejected.length} 句` }}</button>
      </div>
      <div class="card">
        <div class="row between">
          <div><div class="muted small">家乡</div><b>{{ me.homeProvince }}{{ me.homeCity !== me.homeProvince ? me.homeCity : '' }}{{ me.homeCounty }}</b></div>
          <button v-if="!editing" class="btn sm" @click="editing = true">修改</button>
        </div>
        <template v-if="editing">
          <div style="margin-top: 10px"><RegionPicker v-model="place" :geo-enabled="me.geoEnabled" /></div>
          <div class="row" style="margin-top: 10px"><button class="btn primary sm" :disabled="!place.county" @click="saveHome">保存</button><button class="btn sm" @click="editing = false">取消</button></div>
        </template>
        <p v-if="msg" class="small" :class="msg === '已保存' ? 'ok' : 'bad'">{{ msg }}</p>
      </div>
      <RouterLink class="btn block" to="/change-password">修改密码</RouterLink>
      <button class="btn block" style="margin-top: 8px" @click="out">退出登录</button>
    </template>
  </div>
</template>

<style scoped>
.nums { display: grid; grid-template-columns: repeat(3, 1fr); row-gap: 12px; margin-top: 12px; border-top: 1px solid #f3f4f6; padding-top: 10px; }
.nums .v.ok { color: var(--green); }
.nums div { display: flex; flex-direction: column; }
.nums .v { font-size: 18px; font-weight: 600; }
.nums .l { font-size: 12px; color: var(--muted); }
.back { display: inline-flex; align-items: center; gap: 2px; }
.rej { padding: 6px 0; border-top: 1px solid #f3f4f6; }
</style>
