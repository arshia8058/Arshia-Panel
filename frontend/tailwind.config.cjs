const path = require('node:path');
const v = (name) => `rgb(var(--${name}) / <alpha-value>)`;
module.exports = {
  content: [path.join(__dirname, 'index.html'), path.join(__dirname, 'src/**/*.{ts,tsx}')],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        bg: v('bg'),
        side: v('side'),
        panel: v('panel'),
        panel2: v('panel2'),
        field: v('field'),
        line: v('line'),
        fg: v('fg'),
        muted: v('muted'),
        accent: v('accent'),
        accent2: v('accent2'),
        ok: v('ok'),
        warn: v('warn'),
        bad: v('bad')
      },
      fontFamily: {
        sans: ['Vazirmatn', 'system-ui', 'Segoe UI', 'Tahoma', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace']
      },
      /* one tight radius scale for the whole product (no 20px pillows) */
      borderRadius: { sm: '3px', DEFAULT: '4px', md: '5px', lg: '7px', xl: '9px', '2xl': '11px', '3xl': '13px', xl2: '9px' },
      fontSize: { '2xs': ['10.5px', '1.5'] },
      keyframes: {
        fadeIn: { from: { opacity: 0, transform: 'translateY(4px)' }, to: { opacity: 1, transform: 'none' } },
        pop: { from: { opacity: 0, transform: 'scale(.97)' }, to: { opacity: 1, transform: 'none' } }
      },
      animation: { fadeIn: 'fadeIn .25s ease-out', pop: 'pop .18s ease-out' }
    }
  },
  plugins: []
};
