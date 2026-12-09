/**
 * 谁正在审核哪个包（只在内存里记，单进程；重启丢了也没关系，审核页 20 秒报一次会马上补上）。
 * 审核页打开后定时上报心跳，离开时上报离开；超过 TTL 没心跳就算离开（关浏览器、断网）。
 * 用途：审核列表标出“某某审核中”，避免多人质检同时审同一个包。
 */
const TTL_MS = 75_000;

interface Viewer { userId: number; name: string; since: number; at: number }
const byPkg = new Map<number, Map<number, Viewer>>();

/** 测试用：清空 */
export function resetPresence() {
  byPkg.clear();
}

function alive(pid: number, now = Date.now()): Viewer[] {
  const m = byPkg.get(pid);
  if (!m) return [];
  for (const [uid, v] of m) if (now - v.at > TTL_MS) m.delete(uid);
  if (!m.size) byPkg.delete(pid);
  return [...m.values()].sort((a, b) => a.since - b.since);
}

/** 审核页心跳：记下（或刷新）这个人在看这个包，返回其他正在看的人 */
export function touchPresence(pid: number, userId: number, name: string): Viewer[] {
  const now = Date.now();
  let m = byPkg.get(pid);
  if (!m) byPkg.set(pid, (m = new Map()));
  const old = m.get(userId);
  // 一个人同一时间只算在一个包上：打开新包时，从别的包里去掉
  if (!old) for (const [p, mm] of byPkg) if (p !== pid) mm.delete(userId);
  m.set(userId, { userId, name, since: old?.since ?? now, at: now });
  return alive(pid, now).filter((v) => v.userId !== userId);
}

export function leavePresence(pid: number, userId: number) {
  byPkg.get(pid)?.delete(userId);
}

/** 列表用：这些包分别有谁在审核 */
export function presenceOf(pids: number[]): Map<number, Viewer[]> {
  const now = Date.now();
  const out = new Map<number, Viewer[]>();
  for (const pid of pids) {
    const v = alive(pid, now);
    if (v.length) out.set(pid, v);
  }
  return out;
}
