/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/renderer/index.html', './src/renderer/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: {
          950: '#10121b',
          900: '#141824',
          800: '#1a1f2e',
          700: '#232a3d',
          600: '#303a51',
          500: '#45516c',
          400: '#5b6985',
        },
        accent: {
          DEFAULT: '#9caeff',
          hover: '#bbc7ff',
          dim: '#465fce',
          soft: '#9caeff20',
          glow: '#7b99ff55',
        },
        speak: '#3fd68c',
      },
      fontFamily: {
        sans: ['Inter', 'Segoe UI Variable', 'Segoe UI', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        // Sombras com cor da base, não pretas: pretas sujam fundo escuro.
        card: '0 1px 2px rgba(0,0,0,.4), 0 8px 24px -8px rgba(0,0,0,.5)',
        pop: '0 4px 12px rgba(0,0,0,.5), 0 16px 48px -12px rgba(0,0,0,.6)',
        glow: '0 0 0 1px rgba(91,140,255,.35), 0 0 24px -4px rgba(91,140,255,.45)',
      },
      keyframes: {
        'fade-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(8px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'pop-in': {
          from: { opacity: '0', transform: 'scale(.96) translateY(6px)' },
          to: { opacity: '1', transform: 'scale(1) translateY(0)' },
        },
        'slide-down': {
          from: { opacity: '0', transform: 'translateY(-6px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'spin-slow': {
          to: { transform: 'rotate(360deg)' },
        },
        shimmer: {
          '100%': { transform: 'translateX(100%)' },
        },
      },
      animation: {
        'fade-in': 'fade-in .2s ease-out both',
        'fade-up': 'fade-up .28s cubic-bezier(.22,1,.36,1) both',
        'pop-in': 'pop-in .2s cubic-bezier(.22,1,.36,1) both',
        'slide-down': 'slide-down .16s cubic-bezier(.22,1,.36,1) both',
        'spin-slow': 'spin-slow 1.1s linear infinite',
        shimmer: 'shimmer 1.6s infinite',
      },
    },
  },
  plugins: [],
};
