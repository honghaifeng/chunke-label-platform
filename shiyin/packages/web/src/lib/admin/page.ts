/** 前端分页：数据变少（筛选、删除、刷新）后当前页越界时自动夹回 1..总页数，避免列表空白、分页条消失 */
import { computed, ref, watch } from 'vue';

/** 把页码夹到 1..总页数 */
export const clampPage = (page: number, total: number, size: number) => Math.min(Math.max(1, Math.ceil(total / size)), Math.max(1, page));

export function useClientPage<T>(list: () => T[], size: number) {
  const page = ref(1);
  const total = computed(() => list().length);
  // 渲染时先用夹过的页码，再把 page 本身也改回来（分页条高亮跟着对）
  const cur = computed(() => clampPage(page.value, total.value, size));
  watch(cur, (p) => {
    if (page.value !== p) page.value = p;
  }, { immediate: true });
  const paged = computed(() => list().slice((cur.value - 1) * size, cur.value * size));
  return { page, paged };
}
