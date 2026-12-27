import type { Db } from '../db/db';
import type { EventRecorder } from './events';
import type { EngineDeps } from './engine';
import type { SearchBotVerifier } from './searchbot';
import type { SiteStore } from './store';
import type { TapStore } from './taps';
import type { VisitorReputation, GeoIndex } from '@mshield/shield-core';

/** 防护盾运行时的各项设置。来自环境变量，见 config.ts。 */
export interface ShieldSettings {
  /** 反向代理在访客真实 IP 右边固定追加的跳数。trae-deploy 是 2。 */
  trustedHops: number;
  /** 构建好的脚本所在的目录。 */
  clientDir: string;
  /** 题目素材所在的目录。 */
  assetsDir: string;
  /** 脚本的版本号，拼在脚本地址里。 */
  build: string;
  /** 对外的访问地址，例如 https://m-shield.traesite.cn。控制台生成接入代码时用。 */
  publicUrl: string | null;
  /** 回源时等源站响应头的最长时间。边缘 30 秒会断开，这里要更短。 */
  originHeadersTimeoutMs: number;
  /** 回源时响应体两个数据块之间的最长空闲时间。 */
  originBodyIdleMs: number;
  /** 额外信任的 CA 证书文件（PEM）。null 表示只信任系统自带的根证书。 */
  originCaFile: string | null;
  /** Cookie 是否只走 HTTPS。 */
  cookieSecure: boolean;
}

/** 防护盾各个入口共用的服务对象。挂在 app.shield 上。 */
export interface ShieldServices {
  db: Db;
  store: SiteStore;
  recorder: EventRecorder;
  deps: EngineDeps;
  verifier: SearchBotVerifier;
  settings: ShieldSettings;
  /**
   * 跨站点的访客信誉、逐击上报的到达时刻。都是**单进程内存**：进程重启、实例休眠、多实例部署都会丢，
   * 丢了只等于「少一个加分信号」，不会误伤。测试里可以在 beforeEach 重置。
   */
  reputation: VisitorReputation;
  taps: TapStore;
  /** 离线 IP 库（ASN/国家）。没有带库时是空索引，查询永远返回 null。 */
  geo: GeoIndex;
}
