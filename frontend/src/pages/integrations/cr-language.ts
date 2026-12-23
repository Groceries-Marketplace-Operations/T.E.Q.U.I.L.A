import { useLang } from '../../i18n';

export function useCrLanguage() {
  const { lang } = useLang();
  return (es: string, en: string, zh: string) => lang === 'es' ? es : lang === 'zh-CN' ? zh : en;
}
