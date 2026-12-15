/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: ['./entrypoints/**/*.{html,ts,tsx}', './src/ui/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'sans-serif'],
        mono: ['JetBrains Mono', 'Fira Code', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
};
