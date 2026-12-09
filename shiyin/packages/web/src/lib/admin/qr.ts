/**
 * 邀请二维码：画成一张能直接发群里的图片（上面组织名，中间二维码，下面“微信或手机浏览器扫码报名”）。
 */
import qrcode from 'qrcode-generator';

export function inviteQr(url: string, title: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const n = qr.getModuleCount();
  const W = 600;
  const pad = 60;
  const cell = Math.floor((W - pad * 2) / n);
  const size = cell * n;
  const top = 110;
  const H = top + size + 120;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  g.fillStyle = '#0f172a';
  g.textAlign = 'center';
  g.font = 'bold 34px "PingFang SC", "Microsoft YaHei", sans-serif';
  g.fillText(title.length > 16 ? `${title.slice(0, 16)}…` : title, W / 2, 62);
  g.font = '22px "PingFang SC", "Microsoft YaHei", sans-serif';
  g.fillStyle = '#64748b';
  g.fillText('方言录音兼职报名', W / 2, 94);
  const x0 = Math.floor((W - size) / 2);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) g.fillRect(x0 + k * cell, top + r * cell, cell, cell);
  g.fillStyle = '#0f172a';
  g.font = '24px "PingFang SC", "Microsoft YaHei", sans-serif';
  g.fillText('用微信或手机浏览器扫码报名', W / 2, top + size + 50);
  g.fillStyle = '#94a3b8';
  g.font = '16px monospace';
  g.fillText(url, W / 2, top + size + 86);
  return c.toDataURL('image/png');
}
