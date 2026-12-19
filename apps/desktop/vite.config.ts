import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vendor 拆包：把体积大且版本稳定的第三方库从主入口拆成独立 chunk，
// 发版时用户只需重下业务代码，vendor chunk 可长期命中缓存。
// shiki 的按需语言包（shiki/langs/*.mjs -> @shikijs/langs）不参与拆分，
// 交回 Rollup 默认逻辑以保持每个语言独立 chunk、按需加载。
function manualChunks(id: string): string | undefined {
  // Windows 下 id 可能使用反斜杠，统一成正斜杠再匹配
  const normalized = id.replace(/\\/g, '/');
  if (!normalized.includes('/node_modules/')) return undefined;

  // shiki 语言包（含语言之间互相引用的公共语法）：保持默认按需拆分
  if (/\/node_modules\/(?:@shikijs\/langs|shiki\/dist\/langs)\//.test(normalized)) {
    return undefined;
  }

  // React 运行时
  if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) {
    return 'vendor-react';
  }

  // Radix UI 组件族
  if (/\/node_modules\/@radix-ui\//.test(normalized)) {
    return 'vendor-radix';
  }

  // Shiki 核心与引擎（oniguruma wasm 如被打入也归到这里）
  if (
    /\/node_modules\/(?:shiki|@shikijs)\//.test(normalized) ||
    /oniguruma|onig\.wasm/i.test(normalized)
  ) {
    return 'vendor-shiki';
  }

  // 其余第三方依赖（framer-motion、lucide-react、zustand 等）
  return 'vendor-misc';
}

export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    port: 5183,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome120',
    rollupOptions: {
      output: {
        manualChunks,
      },
    },
  },
});
