<script setup lang="ts">
/**
 * 省 / 市 / 区县 三级选择（国家统计局行政区划，china-division，MIT）+ 可选的“定位获取”。
 * 直辖市在数据里的市是“市辖区”，显示成省名；省直辖县级市（如仙桃）的市是“省直辖县级行政区划”，显示成“省直辖”。
 */
import { computed, ref } from 'vue';
import pca from 'china-division/dist/pca.json';
import { ApiError, get } from '../lib/api';
import Icon from './Icon.vue';

export interface Place {
  province: string;
  city: string;
  county: string;
  source: 'gps' | 'manual';
  lat?: number;
  lng?: number;
}

const props = defineProps<{ modelValue: Place; geoEnabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [v: Place] }>();
const data = pca as Record<string, Record<string, string[]>>;

const provinces = Object.keys(data);
const rawCity = ref('');
const cityLabel = (prov: string, c: string) => (c === '市辖区' ? prov : c === '省直辖县级行政区划' ? `${prov.replace(/省$/, '')}省直辖` : c);
const cities = computed(() => (props.modelValue.province ? Object.keys(data[props.modelValue.province] ?? {}) : []));
const counties = computed(() => {
  const p = data[props.modelValue.province];
  if (!p) return [];
  const raw = rawCity.value || cities.value.find((c) => cityLabel(props.modelValue.province, c) === props.modelValue.city) || '';
  return p[raw] ?? [];
});

function set(patch: Partial<Place>) {
  emit('update:modelValue', { ...props.modelValue, source: 'manual', lat: undefined, lng: undefined, ...patch });
}
function pickProvince(v: string) {
  rawCity.value = '';
  const only = Object.keys(data[v] ?? {});
  // 直辖市只有一个“市辖区”，自动选上
  if (only.length === 1) {
    rawCity.value = only[0];
    set({ province: v, city: cityLabel(v, only[0]), county: '' });
  } else set({ province: v, city: '', county: '' });
}
function pickCity(raw: string) {
  rawCity.value = raw;
  set({ city: cityLabel(props.modelValue.province, raw), county: '' });
}

const locating = ref(false);
const geoError = ref('');
async function locate() {
  geoError.value = '';
  if (!navigator.geolocation) {
    geoError.value = '这个浏览器不支持定位，请手动选择';
    return;
  }
  locating.value = true;
  try {
    const pos = await new Promise<GeolocationPosition>((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: false, timeout: 15000, maximumAge: 300000 }),
    );
    const { latitude: lat, longitude: lng } = pos.coords;
    const r = await get<{ province: string; city: string; county: string }>(`/api/geo/reverse?lat=${lat}&lng=${lng}`);
    // 用定位结果对上行政区划里的标准名称
    const prov = provinces.find((p) => p === r.province) ?? r.province;
    const rawCities = Object.keys(data[prov] ?? {});
    const raw = rawCities.find((c) => c === r.city) ?? rawCities.find((c) => (data[prov][c] ?? []).includes(r.county)) ?? '';
    rawCity.value = raw;
    emit('update:modelValue', { province: prov, city: raw ? cityLabel(prov, raw) : r.city, county: r.county, source: 'gps', lat, lng });
  } catch (err) {
    const e = err as GeolocationPositionError | ApiError;
    geoError.value = 'code' in e && typeof e.code === 'number'
      ? (e.code === 1 ? '没有定位权限：请在浏览器设置里允许定位，或手动选择' : '定位失败，请到信号好的地方再试，或手动选择')
      : (e as Error).message;
  } finally {
    locating.value = false;
  }
}
</script>

<template>
  <div class="picker">
    <div class="row3">
      <select class="input" :value="modelValue.province" @change="pickProvince(($event.target as HTMLSelectElement).value)">
        <option value="" disabled>省</option>
        <option v-for="p in provinces" :key="p" :value="p">{{ p }}</option>
      </select>
      <select class="input" :value="rawCity || cities.find((c) => cityLabel(modelValue.province, c) === modelValue.city) || ''" :disabled="!modelValue.province" @change="pickCity(($event.target as HTMLSelectElement).value)">
        <option value="" disabled>市</option>
        <option v-for="c in cities" :key="c" :value="c">{{ cityLabel(modelValue.province, c) }}</option>
      </select>
      <select class="input" :value="modelValue.county" :disabled="!counties.length" @change="set({ county: ($event.target as HTMLSelectElement).value })">
        <option value="" disabled>区县</option>
        <option v-for="k in counties" :key="k" :value="k">{{ k }}</option>
      </select>
    </div>
    <div v-if="geoEnabled" class="row" style="margin-top: 8px">
      <button type="button" class="btn sm" :disabled="locating" @click="locate"><Icon name="location" /> {{ locating ? '定位中…' : '定位获取' }}</button>
      <span v-if="modelValue.source === 'gps' && modelValue.county" class="ok small">已按定位填写，不对可以手动改</span>
    </div>
    <p v-if="geoError" class="warn small" style="margin: 6px 0 0">{{ geoError }}</p>
  </div>
</template>

<style scoped>
.row3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
.row3 .input { margin-top: 0; padding-left: 6px; padding-right: 2px; }
</style>
