<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ageBand, AGE_BAND_LABEL, OCCUPATIONS, speakerProblems, type SpeakerInput } from '@shiyin/shared';
import { get, post } from '../../lib/api';
import { loadMe } from '../../lib/auth';
import RegionPicker, { type Place } from '../../components/RegionPicker.vue';

const route = useRoute();
const router = useRouter();
const code = String(route.params.code);
const org = ref<{ orgName: string; geoEnabled: boolean } | null>(null);
const loadError = ref('');
const error = ref('');
const busy = ref(false);
const touched = ref(false);

const place = ref<Place>({ province: '', city: '', county: '', source: 'manual' });
const f = reactive({
  phone: '', password: '', password2: '', displayName: '', gender: '' as '' | 'male' | 'female', age: null as number | null, occupation: '',
  consent: false,
});

onMounted(async () => {
  try {
    org.value = await get(`/api/join/${encodeURIComponent(code)}`);
  } catch (err) {
    loadError.value = (err as Error).message;
  }
});

const band = computed(() => (f.age ? ageBand(Number(f.age)) : null));
const problems = computed(() => {
  const p: string[] = [];
  if (!/^1\d{10}$/.test(f.phone)) p.push('请填写 11 位手机号');
  if (f.password.length < 8 || !/[A-Za-z]/.test(f.password) || !/\d/.test(f.password)) p.push('密码至少 8 位，且同时包含字母和数字');
  else if (f.password !== f.password2) p.push('两次输入的密码不一致');
  if (!place.value.county) p.push('请选择或定位你的家乡（省、市、区县）');
  const sp = speakerProblems({
    nameAbbr: f.displayName, gender: f.gender as 'male', age: Number(f.age), occupation: f.occupation,
    nativeProvince: place.value.province || '-', nativeCity: place.value.city, nativeCounty: place.value.county || '-', residence: place.value.county || '-',
    longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: f.consent,
  } as SpeakerInput, { province: place.value.province || '-', city: place.value.city, county: place.value.county || '-' });
  return [...p, ...sp.filter((x) => !x.startsWith('请填写姓名缩写')).map((x) => x.replace('须为本区县', '须为家乡'))]
    .concat(f.displayName.trim() ? [] : ['请填写姓名']);
});

async function submit() {
  touched.value = true;
  error.value = '';
  if (problems.value.length) return;
  busy.value = true;
  try {
    await post(`/api/join/${encodeURIComponent(code)}/register`, {
      phone: f.phone, password: f.password, displayName: f.displayName.trim(), gender: f.gender, age: Number(f.age), occupation: f.occupation,
      homeProvince: place.value.province, homeCity: place.value.city, homeCounty: place.value.county,
      locSource: place.value.source, locLat: place.value.lat, locLng: place.value.lng,
      consent: f.consent,
    });
    await loadMe();
    await router.replace('/w');
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="page">
    <div class="hero">
      <div class="mark">拾</div>
      <div>
        <div class="title">方言录音兼职报名</div>
        <div class="muted small">{{ org ? `邀请方：${org.orgName}` : '' }}</div>
      </div>
    </div>
    <p v-if="loadError" class="banner bad">{{ loadError }}<br /><RouterLink to="/login" class="small">已经报过名？直接登录</RouterLink></p>

    <form v-if="org" @submit.prevent="submit">
      <div class="card">
        <div class="sec">账号</div>
        <label class="field">手机号<input v-model.trim="f.phone" inputmode="numeric" maxlength="11" autocomplete="tel" /></label>
        <label class="field">密码<input v-model="f.password" type="password" placeholder="至少 8 位，含字母和数字" autocomplete="new-password" /></label>
        <label class="field">再输一次密码<input v-model="f.password2" type="password" autocomplete="new-password" /></label>
      </div>

      <div class="card">
        <div class="sec">个人信息</div>
        <div class="row">
          <label class="field grow">姓名<input v-model="f.displayName" maxlength="20" /></label>
          <label class="field" style="width: 90px">年龄<input v-model.number="f.age" type="number" inputmode="numeric" /></label>
        </div>
        <p v-if="band" class="small muted" style="margin: -4px 0 8px">{{ AGE_BAND_LABEL[band] }}</p>
        <div class="field">性别
          <div class="seg">
            <button type="button" :class="{ on: f.gender === 'male' }" @click="f.gender = 'male'">男</button>
            <button type="button" :class="{ on: f.gender === 'female' }" @click="f.gender = 'female'">女</button>
          </div>
        </div>
        <label class="field">职业<select v-model="f.occupation"><option value="" disabled>请选择</option><option v-for="o in OCCUPATIONS" :key="o">{{ o }}</option></select></label>
      </div>

      <div class="card">
        <div class="sec">家乡</div>
        <RegionPicker v-model="place" :geo-enabled="org.geoEnabled" />
      </div>

      <div class="card consent">
        <p class="small">
          <b>知情同意</b><br />
          你录制的语音及年龄、性别、家乡等信息将用于方言语音数据采集，交付给数据需求方用于语音技术研发，不会公开你的姓名和手机号。你可以随时停止录音。
        </p>
        <label class="row"><input v-model="f.consent" type="checkbox" /> 我已阅读并同意</label>
      </div>

      <div v-if="touched && problems.length" class="banner bad"><div v-for="p in problems" :key="p">✗ {{ p }}</div></div>
      <p v-if="error" class="banner bad">{{ error }}<template v-if="error.includes('已经注册过')"> <RouterLink to="/login">去登录</RouterLink></template></p>
      <button class="btn primary block lg" :disabled="busy">{{ busy ? '提交中…' : '报名并进入' }}</button>
      <p class="center small muted">已经报过名？<RouterLink to="/login">直接登录</RouterLink></p>
    </form>
  </div>
</template>

<style scoped>
.hero { display: flex; align-items: center; gap: 12px; margin: 8px 0 14px; }
.mark { width: 40px; height: 40px; border-radius: 10px; background: var(--accent); color: #fff; font-weight: 700; font-size: 18px; display: flex; align-items: center; justify-content: center; }
.title { font-size: 19px; font-weight: 600; }
.sec { font-size: 13px; color: var(--muted); margin-bottom: 10px; }
.seg { display: inline-flex; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; margin-top: 4px; }
.seg button { border: 0; background: #fff; padding: 6px 16px; font-size: 14px; color: var(--ink); }
.seg button + button { border-left: 1px solid var(--line); }
.seg button.on { background: var(--accent); color: #fff; }
.consent p { margin: 0 0 8px; line-height: 1.6; }
.consent input { width: 18px; height: 18px; }
.center { text-align: center; }
</style>
