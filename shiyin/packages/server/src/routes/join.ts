/**
 * 兼职通过邀请链接注册（不需要登录）。注册即进入邀请链接所属的组织，账号就是发音人本人。
 * 校验：20 岁以上、性别、职业、家乡、同意知情同意书。
 */
import { createPlatformUser } from '../accounts';
import { Router } from 'express';
import { CONSENT_VERSION, speakerProblems, type SpeakerInput } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { hashPassword, passwordProblem } from '../auth/password';
import { createSession, setSessionCookie } from '../auth/session';
import { workerChange } from '../workerChanges';

const PHONE_RE = /^1\d{10}$/;

/** 每个 IP 每小时最多注册 20 个，防止被刷 */
const GONE = '邀请链接无效或已失效（可能已经换了新链接），请向带你的老师要新的链接';
/** 链接对不上 → 404；组织停止报名 → 410，说清楚是暂停报名 */
function inviteError(org: { name: string; active: boolean } | undefined) {
  if (!org) return { status: 404, error: GONE };
  if (!org.active) return { status: 410, error: `“${org.name}”暂停报名了，请联系带你的老师` };
  return null;
}
const regCount = new Map<string, { n: number; until: number }>();

export function joinRouter(ctx: AppCtx) {
  const r = Router();

  r.get('/:code', async (req, res) => {
    const org = (await ctx.db.query<{ name: string; active: boolean }>('select name, active from sy_organizations where invite_code = $1', [req.params.code])).rows[0];
    const bad = inviteError(org);
    if (bad) return res.status(bad.status).json({ error: bad.error });
    res.json({ orgName: org.name, geoEnabled: !!ctx.config.amapKey, consentVersion: CONSENT_VERSION });
  });

  r.post('/:code/register', async (req, res) => {
    const org = (await ctx.db.query<{ id: number; name: string; active: boolean }>('select id, name, active from sy_organizations where invite_code = $1', [req.params.code])).rows[0];
    const bad = inviteError(org);
    if (bad) return res.status(bad.status).json({ error: bad.error });
    const ip = req.ip ?? '';
    const rc = regCount.get(ip);
    if (rc && rc.until > Date.now() && rc.n >= 20) return res.status(429).json({ error: '注册太频繁，请稍后再试' });

    const b = req.body ?? {};
    const phone = String(b.phone ?? '').trim();
    const name = String(b.displayName ?? '').trim();
    if (!PHONE_RE.test(phone)) return res.status(400).json({ error: '请填写 11 位手机号' });
    if (!name || name.length > 20) return res.status(400).json({ error: '请填写姓名（20 字以内）' });
    const pw = passwordProblem(String(b.password ?? ''));
    if (pw) return res.status(400).json({ error: pw });

    const home = { province: String(b.homeProvince ?? '').trim(), city: String(b.homeCity ?? '').trim(), county: String(b.homeCounty ?? '').trim() };
    if (!home.province || !home.county) return res.status(400).json({ error: '请选择或定位你的家乡（省、市、区县）' });
    const input: SpeakerInput = {
      nameAbbr: name, gender: b.gender, age: Number(b.age), occupation: String(b.occupation ?? ''),
      nativeProvince: home.province, nativeCity: home.city, nativeCounty: home.county, residence: home.county,
      // 长期生活/父母本地/学龄前会说等不再逐项问卷（2026-12-01 决定），由组织方招人时把关，入库按“符合”记录
      longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: b.consent === true,
    };
    const problems = speakerProblems(input, home);
    if (problems.length) return res.status(400).json({ error: problems[0], problems });

    // 手机号注册过：直接登录。不在这个组织的，说明换组织要找管理员（不透露原来在哪个组织）
    const dup = (await ctx.db.query<{ org_id: number | null }>('select org_id from sy_users where username = $1 or phone = $1 limit 1', [phone])).rows[0];
    if (dup) {
      const same = dup.org_id !== null && Number(dup.org_id) === Number(org.id);
      return res.status(409).json({
        error: same ? '这个手机号已经注册过，请直接登录' : `这个手机号已经注册过，请直接登录。账号不在“${org.name}”，报名链接不会改变所在组织，需要换组织请联系管理员`,
        registered: true,
      });
    }
    const lat = Number(b.locLat);
    const lng = Number(b.locLng);
    const hasLoc = b.locSource === 'gps' && Number.isFinite(lat) && Number.isFinite(lng);
    try {
      const passwordHash = await hashPassword(String(b.password));
      const id = await ctx.db.tx(async (q) => {
        // 手机号就是用户名；平台里已有同名账号（或这个手机号已注册）都按“已注册”处理
        if ((await q.query('select 1 from sy_user_profiles where phone = $1', [phone])).rowCount) throw new Error('UNIQUE phone');
        const uid = await createPlatformUser(q, { username: phone, name, passwordHash, recorder: true });
        await q.query(
          `insert into sy_user_profiles(id, role, org_id, phone, gender, age, occupation,
                             home_province, home_city, home_county, loc_lat, loc_lng, loc_source,
                             long_term_local, parents_local, preschool_dialect, other_dialects, literate, consent_version, consent_at)
           values ($1, 'recorder', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, true, true, true, false, true, $13, now())`,
          [uid, org.id, phone, input.gender, input.age, input.occupation,
            home.province, home.city, home.county, hasLoc ? lat : null, hasLoc ? lng : null, hasLoc ? 'gps' : 'manual', CONSENT_VERSION],
        );
        return uid;
      });
      const cur = rc && rc.until > Date.now() ? rc : { n: 0, until: Date.now() + 3600_000 };
      cur.n++;
      regCount.set(ip, cur);
      await audit(ctx.db, id, 'register', phone, { org: org.id });
      await workerChange(ctx.db, id, 'join', `通过「${org.name}」的邀请链接注册`, id);
      const token = await createSession(ctx.db, id, req.header('user-agent') ?? '');
      setSessionCookie(res, token, ctx.config.cookieSecure);
      res.json({ id });
    } catch (err) {
      if (/unique/i.test(String((err as Error).message))) return res.status(409).json({ error: '这个手机号已经注册过，请直接登录' });
      throw err;
    }
  });

  return r;
}

/**
 * 定位 → 省/市/区县（高德逆地理编码）。浏览器给的是 WGS-84，高德用 GCJ-02，先转换。
 * 没配 AMAP_KEY 时返回 501，前端隐藏“定位获取”按钮。
 */
export function geoRouter(ctx: AppCtx) {
  const r = Router();
  const hits = new Map<string, { n: number; until: number }>();
  r.get('/reverse', async (req, res) => {
    if (!ctx.config.amapKey) return res.status(501).json({ error: '未配置定位服务，请手动选择' });
    const ip = req.ip ?? '';
    const h = hits.get(ip);
    if (h && h.until > Date.now() && h.n >= 30) return res.status(429).json({ error: '定位太频繁，请稍后再试' });
    hits.set(ip, h && h.until > Date.now() ? { ...h, n: h.n + 1 } : { n: 1, until: Date.now() + 600_000 });
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: '坐标不正确' });
    const [gLng, gLat] = wgs84ToGcj02(lng, lat);
    try {
      const url = `https://restapi.amap.com/v3/geocode/regeo?key=${encodeURIComponent(ctx.config.amapKey)}&location=${gLng.toFixed(6)},${gLat.toFixed(6)}&extensions=base`;
      const j = (await (await fetch(url, { signal: AbortSignal.timeout(5000) })).json()) as {
        status: string; info?: string; regeocode?: { addressComponent?: { province?: string; city?: string | string[]; district?: string | string[] } };
      };
      if (j.status !== '1') return res.status(502).json({ error: `定位服务返回错误：${j.info ?? ''}` });
      const a = j.regeocode?.addressComponent ?? {};
      const str = (v: unknown) => (typeof v === 'string' ? v : '');
      // 直辖市的 city 是空数组
      res.json({ province: str(a.province), city: str(a.city) || str(a.province), county: str(a.district) });
    } catch {
      res.status(502).json({ error: '定位服务暂时不可用，请手动选择' });
    }
  });
  return r;
}

/** WGS-84 → GCJ-02（国测局偏移），中国境外原样返回 */
export function wgs84ToGcj02(lng: number, lat: number): [number, number] {
  if (lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271) return [lng, lat];
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  const tLat = (x: number, y: number) => -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
    + ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3
    + ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3
    + ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  const tLng = (x: number, y: number) => 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
    + ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3
    + ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3
    + ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  let dLat = tLat(lng - 105, lat - 35);
  let dLng = tLng(lng - 105, lat - 35);
  const radLat = (lat / 180) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return [lng + dLng, lat + dLat];
}
