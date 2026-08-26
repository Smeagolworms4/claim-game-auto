import { EventEmitter } from 'node:events';
import { t } from './i18n.js';

// Un seul navigateur à la fois : les runs planifiés, les détections manuelles
// et les sessions de login se partagent ce verrou.
//
// Le verrou n'est plus « premier arrivé, les autres se prennent une erreur » :
// les demandes attendent leur tour dans une file. Cliquer « Réclamer » pendant
// une détection ne renvoie plus « occupé », l'action part juste ensuite — et
// l'interface n'a donc plus besoin de griser tous ses boutons.
export const lockEvents = new EventEmitter();

let holder = null;
let since = null;
// { what, at, resolve, reject } — dans l'ordre d'arrivée.
const queue = [];

export const isBusy = () => holder !== null;
export const current = () => (holder ? { what: holder, since } : null);
export const waiting = () => queue.map((q) => ({ what: q.what, at: q.at }));

/** Vrai si ce travail est déjà en cours ou déjà dans la file. */
export const isScheduled = (what) => holder === what || queue.some((q) => q.what === what);

const emit = () => lockEvents.emit('change', current(), waiting());

function take(what) {
  holder = what;
  since = new Date().toISOString();
  emit();
  return () => release(what);
}

export function acquire(what) {
  if (holder) throw new Error(t('error.lockBusy', { what: holder }));
  return take(what);
}

/**
 * Prend le verrou, ou attend son tour. `timeout` protège d'une attente sans
 * fin : une tâche bloquée sur une popup ne doit pas geler l'interface pour
 * autant.
 */
export function acquireWhenFree(what, { timeout = 0 } = {}) {
  if (!holder) return Promise.resolve(take(what));

  return new Promise((resolve, reject) => {
    const entry = { what, at: new Date().toISOString(), resolve, reject };
    if (timeout > 0) {
      entry.timer = setTimeout(() => {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
        emit();
        reject(new Error(t('error.lockTimeout', { what: holder, seconds: Math.round(timeout / 1000) })));
      }, timeout);
    }
    queue.push(entry);
    emit();
  });
}

export function release(what) {
  if (holder && what && holder !== what) return;
  holder = null;
  since = null;

  const next = queue.shift();
  if (!next) {
    emit();
    return;
  }
  clearTimeout(next.timer);
  next.resolve(take(next.what));
}

/**
 * Exécute `fn` sous verrou. Par défaut on attend son tour ; `wait: false`
 * rétablit l'ancien comportement (échec immédiat si occupé).
 */
export async function withLock(what, fn, { wait = true, timeout = 0 } = {}) {
  const done = wait ? await acquireWhenFree(what, { timeout }) : acquire(what);
  try {
    return await fn();
  } finally {
    done();
  }
}
