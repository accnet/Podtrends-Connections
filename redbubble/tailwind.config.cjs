/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './entrypoints/**/*.{html,ts}',
    './src/**/*.{html,ts}',
  ],
  theme: {
    extend: {
      fontSize: {
        base: ['13px', '19px'],
        md: ['14px', '20px'],
      },
      borderRadius: {
        sm: '4px',
        DEFAULT: '5px',
        md: '6px',
      },
    },
  },
  plugins: [],
};
