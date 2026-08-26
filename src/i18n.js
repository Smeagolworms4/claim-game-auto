import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, LANGUAGES, normalizeLanguage } from './config.js';

/**
 * Traductions de l'application (journal, notifications, interface).
 *
 * Les dictionnaires sont de simples fichiers JSON, chargés une bonne fois au
 * démarrage : changer de langue depuis les réglages ne relit rien, ça change
 * juste le dictionnaire consulté par t(). L'interface web reçoit le même JSON
 * via /api/i18n, donc il n'y a qu'une seule source de vérité par langue.
 */
export { LANGUAGES };

// Repli quand une clé manque dans la langue choisie : l'anglais est la langue
// la plus susceptible d'être comprise par tout le monde.
export const FALLBACK = 'en';

export const LANGUAGE_LABELS = {
  fr: 'Français',
  en: 'English',
  es: 'Español',
  it: 'Italiano',
  pt: 'Português',
  de: 'Deutsch',
};

// Locale BCP-47 utilisée par Intl (dates, nombres) côté interface.
export const INTL_LOCALES = {
  fr: 'fr-FR',
  en: 'en-GB',
  es: 'es-ES',
  it: 'it-IT',
  pt: 'pt-PT',
  de: 'de-DE',
};

export const localesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'locales');

const dictionaries = {};
for (const lang of LANGUAGES) {
  try {
    dictionaries[lang] = JSON.parse(fs.readFileSync(path.join(localesDir, `${lang}.json`), 'utf8'));
  } catch (err) {
    // Sans dictionnaire on ne plante pas : t() renverra la clé, ce qui reste
    // lisible et laisse l'application démarrer.
    dictionaries[lang] = {};
    console.error(`[i18n] ${lang}.json illisible: ${err.message}`);
  }
}

/** Ramène n'importe quelle étiquette (« fr », « fr-FR », « FR ») à une langue connue. */
export const normalize = normalizeLanguage;

export const language = () => normalize(config.language);

export const dictionary = (lang = language()) => dictionaries[normalize(lang)] || dictionaries[FALLBACK];

export const intlLocale = (lang = language()) => INTL_LOCALES[normalize(lang)] || 'en-GB';

const lookup = (dict, key) =>
  key.split('.').reduce((node, part) => (node == null ? undefined : node[part]), dict);

const fill = (template, params) =>
  String(template).replace(/\{(\w+)\}/g, (whole, name) =>
    params[name] === undefined || params[name] === null ? whole : String(params[name]),
  );

/**
 * Traduit une clé. `params.count` sélectionne au passage la forme
 * singulier/pluriel quand le dictionnaire fournit `<clé>_one` / `<clé>_other`.
 */
export function t(key, params = {}) {
  const suffix = typeof params.count === 'number' ? (Math.abs(params.count) === 1 ? '_one' : '_other') : null;
  const pick = (dict) => (suffix ? lookup(dict, key + suffix) : undefined) ?? lookup(dict, key);
  const value = pick(dictionary()) ?? pick(dictionaries[FALLBACK]) ?? key;
  return typeof value === 'string' ? fill(value, params) : key;
}

/** Liste prête à afficher dans le sélecteur de langue des réglages. */
export const languageOptions = () =>
  LANGUAGES.map((code) => ({ code, label: LANGUAGE_LABELS[code] }));
