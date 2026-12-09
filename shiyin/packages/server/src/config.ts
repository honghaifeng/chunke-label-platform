import path from 'node:path';

/** 标注平台仓库根目录（拾音放在它的 shiyin/ 下）：src 和打包后的 dist 都在 shiyin/packages/server/ 下面，往上四级 */
const PLATFORM_ROOT = path.resolve(import.meta.dirname, '../../../..');

export interface Config {
  port: number;
  /** 拾音自己的文件：录音（files/）、导出包（exports/）、M0 实测（m0/） */
  dataDir: string;
  /** 和标注平台共用的 SQLite 文件（平台的 data/chunke.db）；测试时为 :memory: */
  dbFile: string;
  /** M0 实验页的访问口令（M0 接口专用，M1 起正式功能用账号登录） */
  accessCode: string;
  webDist: string;
  maxWavBytes: number;
  /** Cookie 是否加 Secure。生产环境（HTTPS）必须为 true */
  cookieSecure: boolean;
  /** 首次启动时创建的管理员 */
  adminUsername: string;
  adminPassword: string;
  /** 高德 Web 服务 Key：配置后兼职注册时可以“定位获取”所在区县；不配只能手动选 */
  amapKey: string;
  /** 兼职同时最多领几个未完成的任务包 */
  maxActivePackages: number;
  /** 领取任务包后多少小时内要提交，超时自动释放 */
  packageHours: number;
  /** 只给黑盒测试环境用：Chrome 假麦克风循环播放同一个文件，两次录音可能完全相同，关掉“音频重复”拒收 */
  skipAudioDedup: boolean;
  /** 标注平台（仿阿里供应商后台 mark）的网址，后台“去标注平台”跳转用 */
  labelUrl: string;
  /** 推到标注平台时，项目负责人用平台的哪个账号（平台 users.username） */
  labelOwner: string;
  /** 导出的 zip 保留几天，到期自动删除（导出记录保留，需要时重新导出） */
  exportKeepDays: number;
  /** 每个兼职账号在正式批次里最多计多少秒有效发声时长（默认 2 小时）；领包时参考时长会超出就不让领 */
  maxWorkerFormalSec: number;
  /** 甲方 OSS：交付包解压后逐个文件上传到这里。没配 AccessKey 时上传按钮不可用 */
  oss: OssConfig;
}

export interface OssConfig {
  accessKeyId: string;
  accessKeySecret: string;
  bucket: string;
  /** 域名，如 oss-cn-shanghai.aliyuncs.com；测试时可写 http://127.0.0.1:端口 */
  endpoint: string;
  /** 我们有权限的目录（甲方授权到 QCFY/），交付包里的 source_xxx/... 接在它后面 */
  prefix: string;
  /** 交付包的供应商目录必须是它（source_chunke），防止传错目录 */
  supplier: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  return {
    port: Number(env.PORT ?? 8080),
    dataDir: path.resolve(env.DATA_DIR ?? path.join(PLATFORM_ROOT, 'data', 'shiyin')),
    dbFile: env.SHIYIN_DB === ':memory:' ? ':memory:' : path.resolve(env.SHIYIN_DB ?? path.join(PLATFORM_ROOT, 'data', 'chunke.db')),
    accessCode: (env.ACCESS_CODE ?? '').trim(),
    webDist: path.resolve(env.WEB_DIST ?? path.join(import.meta.dirname, '../../web/dist')),
    /** 单个 WAV 上限：60 秒 16k 16bit 约 1.9MB，留足余量 */
    maxWavBytes: 8 * 1024 * 1024,
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === '1' || env.COOKIE_SECURE === 'true' : production,
    adminUsername: (env.ADMIN_USERNAME ?? 'admin').trim(),
    adminPassword: env.ADMIN_PASSWORD ?? '',
    amapKey: (env.AMAP_KEY ?? '').trim(),
    maxActivePackages: Math.max(1, Number(env.MAX_ACTIVE_PACKAGES ?? 1) || 1),
    /** 可以是小数（测试环境用 0.1 = 6 分钟来验证超时释放） */
    packageHours: Math.max(0.01, Number(env.PACKAGE_HOURS ?? 12) || 12),
    skipAudioDedup: env.SKIP_AUDIO_DEDUP === '1' && !production,
    labelUrl: (env.LABEL_URL ?? 'https://mark.tmpchunke.com').trim().replace(/\/+$/, ''),
    labelOwner: (env.LABEL_OWNER ?? 'admin').trim(),
    exportKeepDays: Math.max(0.01, Number(env.EXPORT_KEEP_DAYS ?? 7) || 7),
    maxWorkerFormalSec: Math.max(60, Number(env.MAX_WORKER_FORMAL_HOURS ?? 2) * 3600 || 7200),
    oss: {
      accessKeyId: (env.OSS_ACCESS_KEY_ID ?? '').trim(),
      accessKeySecret: (env.OSS_ACCESS_KEY_SECRET ?? '').trim(),
      bucket: (env.OSS_BUCKET ?? 'aigc-audio-ext').trim(),
      endpoint: (env.OSS_ENDPOINT ?? 'oss-cn-shanghai.aliyuncs.com').trim(),
      prefix: ((env.OSS_PREFIX ?? 'label/multimodal_audio/QCFY/').trim().replace(/^\/+/, '').replace(/\/*$/, '/')),
      supplier: (env.OSS_SUPPLIER ?? 'chunke').trim(),
    },
  };
}

/** 兼容 M0 代码的全局配置 */
export const config = loadConfig();
