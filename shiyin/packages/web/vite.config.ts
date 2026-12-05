import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import basicSsl from '@vitejs/plugin-basic-ssl';

// mode=lan：自签证书 + 监听局域网，手机连同一 Wi-Fi 用 https://<电脑IP>:5173 访问（首次需在浏览器里选择继续访问）
// 真机测试用 `npm run lan`（构建后用 preview 提供正式版页面）：开发模式断网重连后会整页刷新，可能丢掉还没保存的录音
export default defineConfig(({ mode }) => ({
  plugins: [vue(), ...(mode === 'lan' ? [basicSsl()] : [])],
  resolve: {
    alias: { '@shiyin/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: { '/api': { target: `http://127.0.0.1:${process.env.SERVER_PORT ?? 8080}`, changeOrigin: true } },
  },
  preview: {
    port: 5173,
    proxy: { '/api': { target: `http://127.0.0.1:${process.env.SERVER_PORT ?? 8080}`, changeOrigin: true } },
  },
  worker: { format: 'es' },
  build: { outDir: 'dist', emptyOutDir: true },
}));
