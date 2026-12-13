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
        /* surface scale: card → raised → overlay */
        s1: v('s1'),
        s2: v('s2'),
        s3: v('s3'),
        field: v('field'),
        /* backwards-compatible aliases used by older pages */
        panel: v('s1'),
        panel2: v('s2'),
        /* borders */
        line: v('line'),
        'line-soft': v('line-soft'),
        'line-strong': v('line-strong'),
        /* text scale */
        fg: v('fg'),
        fg2: v('fg2'),
        fg3: v('fg3'),
        fg4: v('fg4'),
        muted: v('fg3'),
        accent: v('accent'),
        'accent-fg': v('accent-fg'),
        accent2: v('accent2'),
        ok: v('ok'),
        warn: v('warn'),
        bad: v('bad'),
        ring: v('ring')
      },
      fontFamily: {
        // per-glyph fallback: Latin renders in Instrument Sans, every Persian glyph falls through to Vazirmatn
        sans: ['Instrument Sans Variable', 'Instrument Sans', 'Vazirmatn', 'system-ui', 'Segoe UI', 'Tahoma', 'sans-serif'],
        display: ['Alata', 'Instrument Sans Variable', 'Vazirmatn', 'system-ui', 'sans-serif'],
        mono: ['Spline Sans Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Vazirmatn', 'monospace']
      },
      /* one tight radius scale for the whole product (no 20px pillows) */
      borderRadius: { sm: '4px', DEFAULT: '8px', md: '10px', lg: '12px', xl: '16px', '2xl': '16px', '3xl': '16px', xl2: '10px' },
      fontSize: { '2xs': ['11px', '1.5'], '2sm': ['12.5px', '1.55'] },
      boxShadow: { e1: 'var(--shadow-1)', e2: 'var(--shadow-2)' },
      keyframes: {
        fadeIn: { from: { opacity: 0, transform: 'translateY(4px)' }, to: { opacity: 1, transform: 'none' } },
        pop: { from: { opacity: 0, transform: 'scale(.97)' }, to: { opacity: 1, transform: 'none' } },
        slideUp: { from: { transform: 'translateY(12px)', opacity: 0 }, to: { transform: 'none', opacity: 1 } }
      },
      animation: { fadeIn: 'fadeIn .22s ease-out', pop: 'pop .16s ease-out', slideUp: 'slideUp .24s cubic-bezier(.2,.8,.2,1)' }
    }
  },
  plugins: []
};
