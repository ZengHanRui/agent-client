import type { Config } from 'tailwindcss';

export default {
  darkMode: ['class'],
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        canvas: 'var(--bg)',
        panel: 'var(--panel)',
        raised: 'var(--panel-2)',
        line: 'var(--line)',
        ink: 'var(--ink)',
        muted: 'var(--muted)',
        faint: 'var(--faint)',
        accent: 'var(--accent)',
        'accent-soft': 'var(--accent-soft)',
        local: 'var(--local)',
        worktree: 'var(--worktree)',
        cloud: 'var(--cloud)',
      },
      fontFamily: {
        sans: [
          '"Segoe UI Variable Text"',
          '"Segoe UI Variable"',
          '"Segoe UI"',
          '"Microsoft YaHei UI"',
          '"Microsoft YaHei"',
          '"PingFang SC"',
          'system-ui',
          'sans-serif',
        ],
        mono: [
          '"Cascadia Code"',
          '"Cascadia Mono"',
          '"JetBrains Mono"',
          '"SFMono-Regular"',
          'Consolas',
          '"Liberation Mono"',
          'monospace',
        ],
      },
      fontSize: {
        '2xs': ['10px', '14px'],
        'xs': ['11px', '16px'],
        'sm': ['12px', '18px'],
        'base': ['13px', '20px'],
        'md': ['14px', '22px'],
        'lg': ['16px', '24px'],
        'xl': ['20px', '28px'],
      },
      spacing: {
        '4.5': '18px',
        '18': '72px',
      },
      borderRadius: {
        card: '10px',
        panel: '12px',
        bubble: '16px',
      },
      boxShadow: {
        panel: '0 8px 28px -12px rgb(0 0 0 / 0.45)',
        float: '0 24px 60px -20px rgb(0 0 0 / 0.6)',
      },
      keyframes: {
        caret: {
          '0%, 45%': { opacity: '1' },
          '50%, 95%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        shimmer: {
          '100%': { transform: 'translateX(100%)' },
        },
        rise: {
          from: { opacity: '0', transform: 'translateY(4px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
      },
      animation: {
        caret: 'caret 1.1s steps(1, end) infinite',
        shimmer: 'shimmer 1.6s infinite',
        rise: 'rise 180ms ease-out',
      },
    },
  },
  plugins: [],
} satisfies Config;
