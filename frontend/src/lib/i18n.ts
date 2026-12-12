/** Two-language UI (Persian RTL / English LTR). Switching reloads the page so every string re-renders. */
export type Lang = 'fa' | 'en';
function initial(): Lang {
  try {
    const v = localStorage.getItem('arshia-lang');
    if (v === 'fa' || v === 'en') return v;
  } catch {
    /* ignore */
  }
  return 'fa';
}
export const LANG: Lang = initial();
export const isFa = LANG === 'fa';
export const L = (fa: string, en: string) => (isFa ? fa : en);
export function setLang(l: Lang) {
  try {
    localStorage.setItem('arshia-lang', l);
  } catch {
    /* ignore */
  }
  location.reload();
}
export function applyDir() {
  document.documentElement.lang = LANG;
  document.documentElement.dir = isFa ? 'rtl' : 'ltr';
}
