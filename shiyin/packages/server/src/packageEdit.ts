/**
 * 任务包编辑（管理员）：导入时按 N 句自动切的包可以手动调整，再发布。
 * - 句子可以在同一批次、同一区县、还没人领（open）的任务包之间移动，也可以移出到“未分包”（package_id 为空，仍属于这个批次）；
 * - 可以用选中的句子新建任务包，或把一个包按每包 N 句拆开；
 * - 包里的句子都移走后，这个包如果从没有过录音就自动删掉；有过录音（被领过又释放）的保留为 0 句，兼职看不到。
 * 已被领取、待审核、已通过的包不能动。
 * 新建的包默认未发布（兼职看不到，管理员勾选后发布）；拆分出来的包沿用原包的发布状态。
 */
import type { Queryable } from './db';

export class EditError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

/** 选中的句子：必须都属于这个批次、同一个区县，所在的包都是 open */
async function pickSentences(q: Queryable, batchId: number, sentenceIds: number[]) {
  const ids = [...new Set(sentenceIds.filter(Number.isInteger))];
  if (!ids.length) throw new EditError('请先勾选句子', 400);
  const rows = (await q.query<{ id: number; region_id: number; package_id: number | null; status: string }>(
    'select id, region_id, package_id, status from sy_sentences where id in (select value from json_each($1)) and batch_id = $2 order by seq', [ids, batchId],
  )).rows;
  if (rows.length !== ids.length) throw new EditError('有句子不属于这个批次，请刷新后重试', 400);
  const regions = new Set(rows.map((r) => r.region_id));
  if (regions.size !== 1) throw new EditError('只能在同一个区县的任务包之间调整句子', 400);
  const from = [...new Set(rows.map((r) => r.package_id).filter((x): x is number => x !== null))];
  if (from.length) {
    const locked = (await q.query<{ id: number; status: string }>('select id, status from sy_packages where id in (select value from json_each($1))', [from])).rows;
    if (locked.some((p) => p.status !== 'open')) throw new EditError('已被领取或已提交的任务包不能调整句子');
  }
  if (rows.some((r) => r.status === 'done')) throw new EditError('已录好的句子不能移动');
  return { ids: rows.map((r) => r.id), regionId: rows[0].region_id, from };
}

/** 重算任务包句数；移空了、从没有过录音的 open 包删掉 */
export async function refreshPackages(q: Queryable, packageIds: number[]) {
  if (!packageIds.length) return;
  await q.query(`update sy_packages as p set size = (select count(*) from sy_sentences s where s.package_id = p.id) where p.id in (select value from json_each($1))`, [packageIds]);
  // 移空了、从没有过录音的包直接删掉（领取记录随之删除）
  await q.query(
    `delete from sy_packages as p where p.id in (select value from json_each($1)) and p.size = 0 and p.status = 'open'
       and not exists (select 1 from sy_recordings c where c.package_id = p.id)`, [packageIds],
  );
}

export async function newPackage(q: Queryable, batchId: number, regionId: number, published = false): Promise<number> {
  const seq = (await q.query<{ n: number }>('select coalesce(max(seq), 0) + 1 as n from sy_packages where batch_id = $1 and region_id = $2', [batchId, regionId])).rows[0].n;
  return (await q.query<{ id: number }>('insert into sy_packages(batch_id, region_id, seq, size, published) values ($1, $2, $3, 0, $4) returning id', [batchId, regionId, seq, published ? 1 : 0])).rows[0].id;
}

/**
 * 把句子移到 target：已有任务包 id、'new'（新建一个包）或 null（移出到未分包）。返回目标包 id（未分包为 null）。
 */
export async function moveSentences(q: Queryable, batchId: number, sentenceIds: number[], target: number | 'new' | null, publishNew = false): Promise<number | null> {
  const s = await pickSentences(q, batchId, sentenceIds);
  let to: number | null = null;
  if (target === 'new') to = await newPackage(q, batchId, s.regionId, publishNew);
  else if (target !== null) {
    const p = (await q.query<{ batch_id: number; region_id: number; status: string }>('select batch_id, region_id, status from sy_packages where id = $1', [target])).rows[0];
    if (!p || p.batch_id !== batchId) throw new EditError('目标任务包不存在', 404);
    if (p.region_id !== s.regionId) throw new EditError('只能移到同一个区县的任务包', 400);
    if (p.status !== 'open') throw new EditError('目标任务包已被领取或已提交，不能再加句子');
    to = target;
  }
  await q.query('update sy_sentences set package_id = $2 where id in (select value from json_each($1))', [s.ids, to]);
  await refreshPackages(q, [...new Set([...s.from, ...(to ? [to] : [])])]);
  return to;
}

/** 按每包 size 句拆开：前 size 句留在原包，其余依次放进新建的包。返回新建的包数 */
export async function splitPackage(q: Queryable, packageId: number, size: number): Promise<number> {
  if (!Number.isInteger(size) || size < 1) throw new EditError('每包句数至少 1 句', 400);
  const p = (await q.query<{ batch_id: number; status: string; published: boolean }>('select batch_id, status, published from sy_packages where id = $1', [packageId])).rows[0];
  if (!p) throw new EditError('任务包不存在', 404);
  if (p.status !== 'open') throw new EditError('已被领取或已提交的任务包不能拆分');
  const ids = (await q.query<{ id: number }>('select id from sy_sentences where package_id = $1 order by seq', [packageId])).rows.map((r) => r.id);
  if (ids.length <= size) throw new EditError(`这个包只有 ${ids.length} 句，不用拆`, 400);
  let made = 0;
  for (let i = size; i < ids.length; i += size) {
    await moveSentences(q, p.batch_id, ids.slice(i, i + size), 'new', !!p.published);
    made++;
  }
  return made;
}

/** 删除任务包：只能删没人领过、没有录音的 open 包，包里的句子回到未分包 */
export async function deletePackage(q: Queryable, packageId: number): Promise<void> {
  const p = (await q.query<{ status: string }>('select status from sy_packages where id = $1', [packageId])).rows[0];
  if (!p) throw new EditError('任务包不存在', 404);
  if (p.status !== 'open') throw new EditError('已被领取或已提交的任务包不能删除');
  if ((await q.query('select 1 from sy_recordings where package_id = $1 limit 1', [packageId])).rowCount) throw new EditError('这个包以前有人录过音，不能删除（可以把句子移走）');
  await q.query('update sy_sentences set package_id = null where package_id = $1', [packageId]);
  await q.query('delete from sy_packages where id = $1', [packageId]);
}

/**
 * 按新的每包句数整体重分：只动“没人领过”的包（open、从没有领取记录、没有录音），
 * 被领过的（录制中、待审核、已通过、领了又释放的）原样保留。
 * 每个区县把可重分包里的句子按原顺序合在一起，重新切成每包 size 句；新包编号接在保留的包后面。
 * 新包的发布状态：这个区县被重分的包全部已发布才发布，否则都不发布（管理员再勾选发布）。
 * 未分包的句子不动。同时把批次的 package_size 改成 size（之后拆包等默认用它）。
 */
export async function resplitBatch(q: Queryable, batchId: number, size: number): Promise<{ removed: number; created: number; sentences: number; regions: number }> {
  if (!Number.isInteger(size) || size < 1 || size > 5000) throw new EditError('每包句数应在 1～5000 之间', 400);
  if (!(await q.query('select 1 from sy_batches where id = $1', [batchId])).rowCount) throw new EditError('批次不存在', 404);
  const free = (await q.query<{ id: number; region_id: number; published: boolean }>(
    `select p.id, p.region_id, p.published from sy_packages p
      where p.batch_id = $1 and p.status = 'open'
        and not exists (select 1 from sy_package_claims pc where pc.package_id = p.id)
        and not exists (select 1 from sy_recordings c where c.package_id = p.id)
      order by p.region_id, p.seq`,
    [batchId],
  )).rows;
  const byRegion = new Map<number, { ids: number[]; published: boolean }>();
  for (const p of free) {
    const g = byRegion.get(p.region_id) ?? { ids: [], published: true };
    g.ids.push(p.id);
    g.published &&= !!p.published;
    byRegion.set(p.region_id, g);
  }
  let created = 0;
  let sentences = 0;
  for (const [regionId, g] of byRegion) {
    // 原顺序：先按原包编号，再按句子在包里的顺序
    const ids = (await q.query<{ id: number }>(
      `select s.id from sy_sentences s join sy_packages p on p.id = s.package_id where s.package_id in (select value from json_each($1)) order by p.seq, s.seq`, [g.ids],
    )).rows.map((r) => r.id);
    await q.query('update sy_sentences set package_id = null where package_id in (select value from json_each($1))', [g.ids]);
    await q.query('delete from sy_packages where id in (select value from json_each($1))', [g.ids]);
    let seq = (await q.query<{ n: number }>('select coalesce(max(seq), 0) as n from sy_packages where batch_id = $1 and region_id = $2', [batchId, regionId])).rows[0].n;
    for (let i = 0; i < ids.length; i += size) {
      const chunk = ids.slice(i, i + size);
      const pid = (await q.query<{ id: number }>(
        'insert into sy_packages(batch_id, region_id, seq, size, published) values ($1, $2, $3, $4, $5) returning id', [batchId, regionId, ++seq, chunk.length, g.published],
      )).rows[0].id;
      await q.query('update sy_sentences set package_id = $2 where id in (select value from json_each($1))', [chunk, pid]);
      created++;
    }
    sentences += ids.length;
  }
  await q.query('update sy_batches set package_size = $2 where id = $1', [batchId, size]);
  return { removed: free.length, created, sentences, regions: byRegion.size };
}
