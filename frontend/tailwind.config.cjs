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
        violet: v('accent3'),
        cyan: v('accent4'),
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
      /* one radius scale for the whole product; the steps are CSS custom properties in index.css so the
         component layer and the utility classes can never drift apart */
      borderRadius: {
        xs: 'var(--r-xs)',
        sm: 'var(--r-sm)',
        DEFAULT: 'var(--r-md)',
        md: 'var(--r-md)',
        lg: 'var(--r-lg)',
        xl: 'var(--r-xl)',
        '2xl': 'var(--r-2xl)',
        '3xl': 'var(--r-2xl)'
      },
      fontSize: { '2xs': ['11px', '1.5'], '2sm': ['12.5px', '1.55'] },
      boxShadow: { e1: 'var(--shadow-1)', e2: 'var(--shadow-2)', sheen: 'var(--sheen)' },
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
