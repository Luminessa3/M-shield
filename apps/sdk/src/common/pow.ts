/**
 * 工作量证明：找一个计数器，让 SHA-256(挑战 + "." + 计数器) 的前导零位数达到难度。
 * 服务端只验一次哈希，浏览器要算几万到上百万次，所以这里的实现要快：
 *   - SHA-256 是同步的纯 JS 实现，不用 crypto.subtle（它每次调用都要走一遍 Promise，太慢）；
 *   - 挑战串对一次验证来说是固定的，先把它整块的部分算成中间状态，之后每次只要算剩下的两三个块；
 *   - 默认放在 Web Worker 里算，不卡页面；建不了 Worker（CSP 限制）就在主线程分片算。
 */

/**
 * 求解。这个函数会被 toString() 之后塞进 Worker 里运行，所以必须自包含：不能引用外面任何东西。
 * 从 start 开始试；shouldStop() 返回 true 时停下来并返回下一次该从哪里继续。
 */
function solvePowCore(
  token: string,
  bits: number,
  start: number,
  shouldStop: (() => boolean) | null,
  onProgress: ((tried: number) => void) | null,
): { counter: string | null; next: number } {
  // ---- SHA-256（同步，纯 JS）----
  const K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  // 把一整块（64 字节）混进状态。
  const mix = (state: Int32Array, view: DataView, offset: number): void => {
    const w = new Int32Array(64);
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!, e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i]! + w[i]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    state[0] = (state[0]! + a) | 0;
    state[1] = (state[1]! + b) | 0;
    state[2] = (state[2]! + c) | 0;
    state[3] = (state[3]! + d) | 0;
    state[4] = (state[4]! + e) | 0;
    state[5] = (state[5]! + f) | 0;
    state[6] = (state[6]! + g) | 0;
    state[7] = (state[7]! + h) | 0;
  };
  const mid = new Int32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const prefix = new TextEncoder().encode(`${token}.`);
  const prefixView = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  const whole = Math.floor(prefix.length / 64);
  for (let i = 0; i < whole; i++) mix(mid, prefixView, i * 64);
  const tailLen = prefix.length - whole * 64;
  // 剩下的部分：tail + 计数器 + 0x80 + 长度。计数器最多 40 位数字，所以总共不会超过 2 个块。
  const buf = new Uint8Array(128);
  buf.set(prefix.subarray(whole * 64), 0);
  const view = new DataView(buf.buffer);
  const state = new Int32Array(8);

  for (let i = start; i < 4_000_000_000; i++) {
    const counter = String(i);
    const clen = counter.length;
    for (let k = 0; k < clen; k++) buf[tailLen + k] = counter.charCodeAt(k);
    const messageLen = tailLen + clen;
    const bitLen = (prefix.length + clen) * 8;
    buf[messageLen] = 0x80;
    let padded = 64;
    if (messageLen + 9 > 64) padded = 128;
    buf.fill(0, messageLen + 1, padded - 8);
    view.setInt32(padded - 8, Math.floor(bitLen / 0x100000000), false);
    view.setInt32(padded - 4, bitLen >>> 0, false);
    state.set(mid);
    for (let o = 0; o < padded; o += 64) mix(state, view, o);

    // 前导零位数
    let zeros = 0;
    for (let w = 0; w < 8; w++) {
      const v = state[w]!;
      if (v === 0) {
        zeros += 8;
        continue;
      }
      for (let bit = 31; bit >= 0; bit--) {
        if ((v >>> bit) & 1) break;
        zeros++;
      }
      break;
    }
    if (zeros >= bits) return { counter, next: i + 1 };
    if (onProgress && (i & 0x3fff) === 0) onProgress(i - start);
    if (shouldStop && (i & 0x3fff) === 3 && shouldStop()) return { counter: null, next: i };
  }
  return { counter: null, next: start };
}

/** 挑战的难度有多少位。服务端把难度写在挑战串里，这里解出来只是为了显示进度。 */
export function powBitsOf(token: string): number {
  try {
    const payload = JSON.parse(atob(token.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))) as { d?: number };
    return typeof payload.d === 'number' ? payload.d : 16;
  } catch {
    return 16;
  }
}

export async function solvePow(token: string, onProgress?: (tried: number) => void): Promise<string> {
  const bits = powBitsOf(token);
  const worker = makeWorker();
  if (worker) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (run: () => Promise<string>): void => {
        if (settled) return;
        settled = true;
        worker.terminate();
        resolve(run());
      };
      // Worker 要是卡住了（理论上不会），两分钟后回退到主线程。
      const timer = setTimeout(() => finish(() => solveOnMainThread(token, bits, onProgress)), 120_000);
      worker.onmessage = (e: MessageEvent) => {
        const data = e.data as { type: string; counter?: string | null; tried?: number };
        if (data.type === 'progress' && onProgress) onProgress(data.tried ?? 0);
        if (data.type === 'done') {
          clearTimeout(timer);
          if (typeof data.counter === 'string') {
            settled = true;
            worker.terminate();
            resolve(data.counter);
          } else finish(() => solveOnMainThread(token, bits, onProgress));
        }
      };
      worker.onerror = () => {
        clearTimeout(timer);
        finish(() => solveOnMainThread(token, bits, onProgress));
      };
      worker.postMessage({ token, bits });
    });
  }
  return solveOnMainThread(token, bits, onProgress);
}

function makeWorker(): Worker | null {
  try {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined') return null;
    const source = `self.onmessage=function(e){var r=(${solvePowCore.toString()})(e.data.token,e.data.bits,0,null,function(n){self.postMessage({type:'progress',tried:n})});self.postMessage({type:'done',counter:r.counter})};`;
    const url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
    const worker = new Worker(url);
    setTimeout(() => URL.revokeObjectURL(url), 5_000);
    return worker;
  } catch {
    return null;
  }
}

/** 主线程分片算：每 20 毫秒让出一次，页面不至于卡死。 */
function solveOnMainThread(token: string, bits: number, onProgress?: (tried: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    let next = 0;
    const step = (): void => {
      const started = performance.now();
      const r = solvePowCore(token, bits, next, () => performance.now() - started > 20, null);
      if (r.counter !== null) {
        resolve(r.counter);
        return;
      }
      if (r.next === next && r.next > 0) {
        // 一片之内一个都没试就超时：这台机器太慢了，放弃。
        reject(new Error('pow-too-slow'));
        return;
      }
      next = r.next;
      if (onProgress) onProgress(next);
      setTimeout(step, 0);
    };
    step();
  });
}
