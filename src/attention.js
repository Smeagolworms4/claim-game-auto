import { randomBytes } from 'node:crypto';
import { config } from './config.js';
import { makeLogger } from './logger.js';
import { notifyEvent } from './notify.js';
import * as state from './state.js';

const log = makeLogger('attention');

/**
 * « Demandes d'intervention » : quand un store réclame une action humaine
 * (captcha Cloudflare, session expirée, compte à lier), on crée un jeton et on
 * notifie l'utilisateur avec un lien qui ouvre directement le VNC sur ce store.
 * Une fois débloqué, le claim de ce store est relancé automatiquement.
 *
 * Les demandes sont persistées dans data/state.json : un lien reçu par SMS doit
 * rester valide même après un redémarrage du conteneur.
 */
const REASONS = {
  captcha: 'un captcha bloque la connexion',
  'login-required': 'la session est expirée, reconnexion nécessaire',
  manual: 'une action manuelle est nécessaire',
  unknown: 'une vérification est nécessaire',
};

const expired = (r) => Date.now() - new Date(r.at).getTime() > config.attentionTtl;

async function prune(entries) {
  // Les demandes résolues restent visibles 24 h : sans ça, une intervention
  // traitée disparaissait en une heure et il ne restait aucune trace de ce qui
  // avait été demandé.
  const dead = entries.filter(
    (r) => expired(r) || (r.resolvedAt && Date.now() - new Date(r.resolvedAt).getTime() > 86400_000),
  );
  if (dead.length) await state.dropAttention(dead.map((r) => r.token));
  return entries.filter((r) => !dead.includes(r));
}

export async function list() {
  return prune(await state.attentionAll());
}

export async function pending() {
  return (await list()).filter((r) => !r.resolvedAt);
}

export async function get(token) {
  const all = await list();
  return all.find((r) => r.token === token) || null;
}

export async function resolve(token) {
  const entry = await get(token);
  if (!entry) return null;
  const { token: _t, ...rest } = entry;
  return state.saveAttention(token, { ...rest, resolvedAt: new Date().toISOString() });
}

// Base du lien : PUBLIC_URL si défini, sinon l'origine par laquelle l'interface
// a été jointe la dernière fois. Un chemin relatif ne sert à rien dans une
// notification reçue sur un téléphone.
export const urlFor = (token) => {
  const base = appUrl();
  return base ? `${base}/unlock/${token}` : `/unlock/${token}`;
};

// Lien vers l'interface elle-même : c'est ce qu'on met dans les notifications
// plutôt qu'un lien par jeu, pour n'avoir qu'un point d'entrée à ouvrir.
export const appUrl = () => config.publicUrl || lastOrigin();

// Injecté par le serveur web pour éviter une dépendance circulaire.
let originGetter = () => null;
export const setOriginSource = (fn) => {
  originGetter = fn;
};
const lastOrigin = () => {
  try {
    return originGetter();
  } catch {
    return null;
  }
};

/**
 * Crée (ou réutilise) une demande pour un store et notifie l'utilisateur.
 *
 * Le dédoublonnage porte sur le couple store + motif, et non sur le seul
 * store : une session expirée en début de run masquait sinon le captcha
 * rencontré juste après, et aucune notification ne partait pour ce dernier.
 */
export async function request(provider, reason, details = '', url = null) {
  const existing = (await pending()).find((r) => r.provider === provider && r.reason === reason);
  if (existing) {
    // Le motif est le même, mais le jeu concerné peut avoir changé : on garde
    // la demande (pas de spam) en rafraîchissant ce qu'elle décrit.
    if ((details && details !== existing.details) || (url && url !== existing.url)) {
      const { token, ...rest } = existing;
      await state.saveAttention(token, { ...rest, details: details || rest.details, url: url || rest.url });
    }
    log.debug(`demande déjà en attente pour ${provider} (${reason})`);
    return existing;
  }

  const token = randomBytes(16).toString('hex');
  const entry = {
    provider,
    reason,
    details,
    url,
    at: new Date().toISOString(),
    notifiedAt: new Date().toISOString(),
    resolvedAt: null,
  };
  await state.saveAttention(token, entry);

  const why = REASONS[reason] || reason;
  log.warn(`intervention requise sur ${provider} : ${why}`);

  await notifyEvent(
    'captcha',
    `🔓 ${provider} — intervention requise`,
    [
      `${why}${details ? ` (${details})` : ''}`,
      url ? `Page concernée (à faire à la main si tu préfères) : ${url}` : '',
      '',
      'Ouvre ce lien pour prendre la main sur le navigateur, débloquer, puis valider :',
      urlFor(token),
      config.publicUrl || lastOrigin()
        ? ''
        : '(ouvre l\'interface une fois, ou définis PUBLIC_URL, pour recevoir un lien complet)',
    ]
      .filter(Boolean)
      .join('\n'),
    { urgent: true, tags: 'lock', click: urlFor(token) },
  );

  return { token, ...entry };
}

/**
 * Relance les demandes non levées. Sans ça, une notification ratée sur le
 * moment ne revenait jamais : les passages suivants réutilisent la demande
 * existante et se taisent, pour ne pas spammer à chaque run.
 */
export async function remindPending() {
  if (!config.attentionRemind) return [];
  const now = Date.now();
  const relances = [];

  for (const r of await pending()) {
    const last = new Date(r.notifiedAt || r.at).getTime();
    if (now - last < config.attentionRemind) continue;

    const { token, ...rest } = r;
    await state.saveAttention(token, { ...rest, notifiedAt: new Date().toISOString() });
    await notifyEvent(
      'captcha',
      `🔔 Rappel — ${r.provider} attend toujours`,
      [`${REASONS[r.reason] || r.reason}${r.details ? ` (${r.details})` : ''}`, '', urlFor(token)].join('\n'),
      { urgent: true, tags: 'bell', click: urlFor(token) },
    );
    relances.push(r.provider);
    log.info(`rappel envoyé pour ${r.provider}`);
  }
  return relances;
}
