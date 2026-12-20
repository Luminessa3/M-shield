import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 本地开发：控制台在 5173，接口在 4787，用代理避免跨域和 Cookie 问题。
export default defineConfig({
  plugins: [react()],
  // 本地开发：控制台在 5173，接口在 4787，用代理避免跨域和 Cookie 问题。
  // /shield 是防护盾自己的入口：挑战脚本、题目素材、访客浏览器调的接口。控制台的「接入指引」里要加载真实的组件脚本，
  // 所以也要转发。这样本地和生产一样是同源。
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4787', changeOrigin: false },
      '/shield': { target: 'http://127.0.0.1:4787', changeOrigin: false },
      '/healthz': { target: 'http://127.0.0.1:4787', changeOrigin: false },
      '/readyz': { target: 'http://127.0.0.1:4787', changeOrigin: false },
    },
  },
  // 构建产物预览，冒烟测试打这个端口。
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
});
