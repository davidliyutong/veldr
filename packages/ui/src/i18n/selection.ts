// @state locale-catalog | Browser window and language | New selection or reset | Load both catalogs before publishing | Release failed imports so a later selection can retry | Application and kit dictionaries
export const locales = [
  { id: 'en', label: 'English', tag: 'en' },
  { id: 'zh-CN', label: '简体中文', tag: 'zh-Hans' },
] as const;
export type Locale = (typeof locales)[number]['id'];
export const isLocale = (value: unknown): value is Locale => locales.some((l) => l.id === value);
export function localeName(id: string, inLocale: Locale) {
  const l = locales.find((x) => x.id === id);
  try {
    return new Intl.DisplayNames([inLocale], { type: 'language' }).of(l?.tag ?? id) ?? l?.label ?? id;
  } catch {
    return l?.label ?? id;
  }
}

export function detectLocale(saved: string | null, languages: readonly string[] = browserLanguages()): Locale {
  if (isLocale(saved)) return saved;
  for (const l of languages) {
    const x = l.toLowerCase();
    if (x.startsWith('zh')) return 'zh-CN';
    if (x.startsWith('en')) return 'en';
  }
  return 'en';
}

export const browserLanguages = (): readonly string[] =>
  typeof navigator === 'undefined'
    ? []
    : navigator.languages?.length
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : [];

export const systemLocale = () => detectLocale(null);

type Vars = Record<string, string | number>;

export function formatMessage(text: string, vars?: Vars): string {
  if (vars) for (const [k, v] of Object.entries(vars)) text = text.split(`{${k}}`).join(String(v));
  return text;
}

type Dictionary<K extends string> = Record<K, string>;
export type MessagesByLocale<K extends string> = Record<Locale, Dictionary<K> | (() => Promise<Dictionary<K>>)>;

// A failed load may be retried. Concurrent consumers share one request and
// a late import cannot replace the entry created after a reset.
export function messageCatalog<K extends string>(sources: MessagesByLocale<K>, install?: (language: Locale, dict: Dictionary<K>) => void) {
  type Entry = { kind: 'loading'; request: Promise<void> } | { kind: 'ready'; dict: Dictionary<K> };
  const entries = new Map<Locale, Entry>();
  function publish(language: Locale, dict: Dictionary<K>) {
    install?.(language, dict);
    entries.set(language, { kind: 'ready', dict });
  }
  for (const { id } of locales) {
    const source = sources[id];
    if (typeof source !== 'function') publish(id, source);
  }
  function get(language: Locale) {
    const entry = entries.get(language);
    return entry?.kind === 'ready' ? entry.dict : undefined;
  }
  function load(language: Locale): Promise<void> {
    const entry = entries.get(language);
    if (entry) return entry.kind === 'loading' ? entry.request : Promise.resolve();
    const source = sources[language];
    if (typeof source !== 'function') {
      publish(language, source);
      return Promise.resolve();
    }
    const pending: Entry = {
      kind: 'loading',
      request: source()
        .then((dict) => {
          if (entries.get(language) === pending) publish(language, dict);
        })
        .finally(() => {
          if (entries.get(language) === pending) entries.delete(language);
        }),
    };
    entries.set(language, pending);
    return pending.request;
  }
  return {
    load,
    get,
    translate: (language: Locale, key: K, vars?: Vars) => formatMessage(get(language)?.[key] ?? get('en')?.[key] ?? key, vars),
    loaded: () => locales.map((l) => l.id).filter((id) => get(id)),
    clear: () => entries.clear(),
  };
}

// The kit and its client publish a single locale after both catalogs arrive.
// A superseded request can warm its cache but cannot change the language.
export function localeRuntime<K extends string>(sources: MessagesByLocale<K>, read: () => Locale, write: (next: Locale) => void) {
  const catalog = messageCatalog(sources);
  const listeners = new Set<() => void>();
  let selection = 0;
  function activate(next: Locale) {
    if (next === read()) return;
    write(next);
    for (const listener of listeners) listener();
  }
  async function loadLocale(setting: string, prepare?: (language: Locale) => Promise<unknown>) {
    const token = ++selection;
    const target = detectLocale(setting);
    for (const language of target === 'en' ? (['en'] as const) : ([target, 'en'] as const)) {
      try {
        await Promise.all([catalog.load(language), prepare?.(language)]);
      } catch {
        if (token !== selection) break;
        continue;
      }
      if (token === selection) activate(language);
      break;
    }
    return read();
  }
  return {
    loadLocale,
    setLocale(setting: string) {
      const next = detectLocale(setting);
      if (!catalog.get(next)) return void loadLocale(next);
      selection++;
      activate(next);
    },
    onLocaleChange(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    t: (key: K, vars?: Vars) => catalog.translate(read(), key, vars),
    translate: catalog.translate,
    isLocaleReady: (l: Locale) => !!catalog.get(l),
    loaded: catalog.loaded,
    reset() {
      selection++;
      catalog.clear();
      activate(systemLocale());
    },
  };
}
