import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  // 接口和防护盾在哪个地址。本地开发默认是 4787。同时跑着两份控制面、要让开发服务器或预览指向另一份的时候
  // （比如对着另起的一份做冒烟测试），用环境变量 MSHIELD_DEV_API 指过去，不用改这个文件。
  // loadEnv 连环境变量一起读：这个包没有装 @types/node，所以不直接用 process.env。
  const api = loadEnv(mode, '.', '').MSHIELD_DEV_API?.trim() || 'http://127.0.0.1:4787';
  const forward = { target: api, changeOrigin: false };

  return {
    plugins: [react()],
    // 本地开发：控制台在 5173，接口在 4787，用代理避免跨域和 Cookie 问题。
    // /shield 是防护盾自己的入口：挑战脚本、题目素材、访客浏览器调的接口。控制台的「接入指引」里要加载真实的组件脚本，
    // 所以也要转发。这样本地和生产一样是同源。
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': forward,
        '/shield': forward,
        '/healthz': forward,
        '/readyz': forward,
      },
    },
    // 构建产物预览，冒烟测试打这个端口。预览沿用上面的代理（Vite 的 preview.proxy 默认就是 server.proxy）。
    preview: {
      port: 4173,
      strictPort: true,
    },
    build: {
      sourcemap: false,
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        output: {
          // 只把自成一体、和其它依赖没有循环的 echarts 单独拆出去；其余依赖放在同一个文件里。
          // 曾试过把 antd 单独拆出来，结果 antd 和它的依赖分属两个文件、互相引用，
          // 执行顺序被打乱，启动时报 "Cannot read properties of undefined (reading 'version')"。
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('echarts') || id.includes('zrender') || id.includes('tslib')) return 'echarts';
            return 'vendor';
          },
        },
      },
    },
  };
});
