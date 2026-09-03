import { EventEmitter } from 'node:events';
import { config } from './config.js';
import { makeLogger } from './logger.js';
import { t } from './i18n.js';
import { withContext, newPage, screenshot } from './browser.js';
import { getProvider } from './providers/index.js';
import * as state from './state.js';
import { notifyEvent, formatReport } from './notify.js';
import { withLock, isBusy as lockIsBusy, isScheduled } from './lock.js';
import * as attention from './attention.js';

const log = makeLogger('runner');

/**
 * Une étape qui ne rend jamais la main (popup inattendue, modale de tunnel
 * d'achat, page qui ne se charge pas) bloquait tout le passage : les jeux
 * suivants et les autres stores n'étaient jamais tentés. On borne donc chaque
 * étape dans le temps ; le dépassement est traité comme un blocage à lever à
 * la main, pas comme une panne.
 */
class Timeout extends Error {}

async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Timeout(t('error.timeout', { label, seconds: Math.round(ms / 1000) }))),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Repart d'une page neuve. Indispensable après un blocage : Epic laisse son
 * tunnel d'achat (iframe + modale) ouvert par-dessus la page, et l'offre
 * suivante héritait de cet écran — un seul jeu coincé emportait tous les
 * autres. Fermer la page annule aussi l'action Playwright encore en vol.
 */
async function resetPage(context, page) {
  try {
    await page?.close().catch(() => {});
    // Le tunnel Epic ouvre parfois une popup : on ne laisse rien derrière.
    for (const other of context.pages()) await other.close().catch(() => {});
    return await newPage(context);
  } catch (err) {
    // Contexte déjà fermé (annulation) : la boucle s'arrêtera juste après.
    log.debug(t('log.runner.pageResetFailed', { error: err.message }));
    return page;
  }
}

export const events = new EventEmitter();

// Annulation : on lève un drapeau (vérifié entre chaque store et chaque offre)
// et on ferme le contexte courant, ce qui interrompt l'action Playwright en vol.
let cancelled = false;
let currentContext = null;

export function cancel() {
  if (!currentContext && !lockIsBusy()) return { cancelled: false, reason: t('runner.nothingRunning') };
  cancelled = true;
  log.warn(t('log.runner.cancelRequested'));
  currentContext?.close().catch(() => {});
  return { cancelled: true };
}

export const isCancelled = () => cancelled;

const CLAIMED_STATUSES = new Set(['claimed']);
// Résultats qui demandent un humain : capture d'écran, demande d'intervention,
// et page remise à zéro avant le jeu suivant.
const BLOCKED_STATUSES = new Set(['captcha', 'manual', 'unknown']);

/**
 * Passe sur un provider : détecte les offres, et les réclame si claim=true.
 */
async function runProvider(name, { claim = true } = {}) {
  const provider = getProvider(name);
  if (!provider) return { provider: name, status: 'error', error: t('runner.unknownProvider') };
  // Un handler d'activation seule (Legacy Games) n'a rien à lister.
  if (typeof provider.list !== 'function') {
    return { provider: name, label: provider.label, status: 'skipped', reason: t('runner.keysOnly') };
  }
  const plog = log.child(name);

  return withContext(name, async (context) => {
    currentContext = context;
    let page = await newPage(context);
    const result = { provider: name, label: provider.label, status: 'ok', offers: [], claimed: [], seen: 0 };

    try {
      const logged = await withTimeout(
        provider.isLoggedIn(page),
        config.stepTimeout,
        t('runner.step.session'),
      );
      result.loggedIn = logged;
      if (!logged) plog.warn(t('log.runner.notLoggedIn'));

      // La détection reste utile sans session (Epic notamment) : on liste
      // toujours ce qu'on peut, on ne bloque que le claim.
      let offers = [];
      try {
        offers = await withTimeout(provider.list(page), config.stepTimeout, t('runner.step.detect'));
      } catch (err) {
        if (!logged) return { ...result, status: 'skipped', reason: t('runner.notLoggedIn') };
        throw err;
      }
      result.seen = offers.length;
      plog.info(t('log.runner.offersFound', { count: offers.length }));
      // L'interface peut afficher la liste sans attendre la fin du run.
      events.emit('listed', { provider: name, offers, loggedIn: logged });

      if (claim && !logged) {
        // On prévient l'utilisateur avec un lien qui ouvre le VNC sur ce store.
        await attention.request(name, 'login-required').catch((err) => plog.warn(err.message));
        return { ...result, status: 'skipped', reason: t('runner.notLoggedIn') };
      }

      for (const offer of offers) {
        if (cancelled) {
          plog.warn(t('log.runner.cancelled'));
          return { ...result, status: 'skipped', reason: t('runner.cancelled') };
        }
        const already = await state.isClaimed(name, offer.id);
        const entry = { ...offer, claimedBefore: already };
        result.offers.push(entry);

        if (!claim) continue;
        if (already) {
          plog.debug(t('log.runner.alreadyClaimed', { title: offer.title }));
          entry.status = 'owned';
          continue;
        }

        try {
          plog.info(t('log.runner.claiming', { title: offer.title }));
          const res = await withTimeout(
            provider.claim(page, offer),
            config.claimTimeout,
            t('runner.step.claim', { title: offer.title }),
          );
          entry.status = res.status;
          entry.message = res.message;
          if (res.code) entry.code = res.code;

          await state.addHistory({
            provider: name,
            title: offer.title,
            url: offer.url,
            status: res.status,
            message: res.message,
            code: res.code,
          });

          // Une clé récupérée est mise de côté : elle doit être activée sur le
          // store partenaire, éventuellement plus tard.
          if (res.code) {
            await state.addKey({
              code: res.code,
              target: res.target,
              title: offer.title,
              from: name,
              url: offer.url,
              // Lien d'activation fourni par le store source : plus sûr que
              // celui qu'on reconstruit.
              redeemUrl: res.redeemUrl || null,
            });
          }

          if (CLAIMED_STATUSES.has(res.status)) {
            await state.markClaimed(name, offer.id, { title: offer.title, url: offer.url, code: res.code });
            result.claimed.push({ title: offer.title, url: offer.url, code: res.code });
            plog.info(t('log.runner.claimedOk', { title: offer.title }));
          } else if (res.status === 'owned') {
            await state.markClaimed(name, offer.id, { title: offer.title, url: offer.url, owned: true });
            plog.info(t('log.runner.inLibrary', { title: offer.title }));
          } else {
            plog.warn(
              res.message
                ? t('log.runner.offerStatusMessage', {
                    title: offer.title,
                    status: t(`status.${res.status}`),
                    message: res.message,
                  })
                : t('log.runner.offerStatus', { title: offer.title, status: t(`status.${res.status}`) }),
            );
            if (BLOCKED_STATUSES.has(res.status)) {
              entry.screenshot = await screenshot(page, name, res.status);
              // « unknown » compte aussi : chez Epic c'est le symptôme d'une
              // modale ou d'un hCaptcha muet, et personne n'était prévenu.
              await attention
                .request(
                  name,
                  res.status,
                  `${offer.title}${res.message ? ` — ${res.message}` : ''}`,
                  offer.url,
                )
                .catch((err) => plog.warn(err.message));
              // L'écran resté ouvert n'a rien à faire sur l'offre suivante.
              page = await resetPage(context, page);
            }
          }
        } catch (err) {
          // Un dépassement de délai n'est pas une panne : c'est un écran qui
          // attend un humain. On le signale comme tel et on passe au jeu
          // suivant plutôt que d'immobiliser tout le passage.
          const blocked = err instanceof Timeout;
          entry.status = blocked ? 'manual' : 'error';
          entry.message = err.message;
          entry.screenshot = await screenshot(page, name, entry.status);
          events.emit('offer', { provider: name, entry });
          await state.addHistory({
            provider: name,
            title: offer.title,
            url: offer.url,
            status: entry.status,
            message: err.message,
          });
          if (blocked) {
            plog.warn(t('log.runner.blocked', { title: offer.title, error: err.message }));
            await attention
              .request(name, 'manual', `${offer.title} — ${err.message}`, offer.url)
              .catch((e) => plog.warn(e.message));
          } else {
            plog.error(t('log.runner.claimFailed', { title: offer.title, error: err.message }));
          }
          page = await resetPage(context, page);
          continue;
        }
        events.emit('offer', { provider: name, entry });
      }
      if (claim) await clearStaleAttention(name, result.offers, plog);
      return result;
    } catch (err) {
      if (cancelled) return { ...result, status: 'skipped', reason: t('runner.cancelled') };
      plog.error(err.message);
      await screenshot(page, name, 'fatal');
      return { ...result, status: 'error', error: err.message };
    } finally {
      currentContext = null;
    }
  });
}

/**
 * Lève les demandes d'intervention d'un store quand le passage vient de se
 * terminer proprement. Amazon confirme souvent une récupération seulement au
 * chargement suivant : la demande créée sur le coup restait en attente, et
 * relançait un rappel toutes les six heures pour un problème déjà réglé.
 *
 * On ne touche pas à « login-required » : c'est l'ouverture d'une session qui
 * la lève, pas un passage sans incident.
 */
async function clearStaleAttention(name, offers, plog) {
  const stillStuck = offers.some((o) => BLOCKED_STATUSES.has(o.status) || o.status === 'error');
  if (stillStuck) return;

  for (const r of await attention.pending()) {
    if (r.provider !== name || !BLOCKED_STATUSES.has(r.reason)) continue;
    await attention.resolve(r.token);
    plog.info(t('log.runner.attentionCleared', { why: t(`reason.${r.reason}`) }));
  }
}

/**
 * Active une clé sur son store cible, dans le contexte navigateur de ce store
 * (une clé GOG a besoin de la session GOG, pas de celle d'Amazon).
 */
/**
 * Lien d'activation, avec la clé pré-remplie quand le store le permet : un clic
 * suffit alors, sans copier-coller.
 */
export function redeemUrl(target, code = null) {
  const c = code ? encodeURIComponent(code) : null;
  const withCode = {
    gog: c && `https://www.gog.com/redeem/${c}`,
    steam: c && `https://store.steampowered.com/account/registerkey?key=${c}`,
    epic: c && `https://store.epicgames.com/redeem?code=${c}`,
    microsoft: c && `https://account.microsoft.com/billing/redeem?code=${c}`,
  }[target];
  if (withCode) return withCode;

  // Legacy Games demande e-mail + clé dans un formulaire : pas de pré-remplissage.
  return {
    gog: 'https://www.gog.com/redeem',
    steam: 'https://store.steampowered.com/account/registerkey',
    epic: 'https://store.epicgames.com/redeem',
    legacy: 'https://legacygames.com/primedeal',
    microsoft: 'https://account.microsoft.com/billing/redeem',
  }[target] || null;
}

async function redeemKey(key) {
  const target = getProvider(key.target);
  if (!target || typeof target.addKey !== 'function') {
    await state.updateKey(key.code, {
      status: 'manual',
      message: key.target
        ? t('runner.key.notAutomated', { target: key.target })
        : t('runner.key.unknownTarget'),
    });
    return { status: 'manual' };
  }

  const klog = log.child(key.target);
  return withContext(key.target, async (context) => {
    const page = await newPage(context);
    try {
      // Les handlers d'activation seule (Legacy) n'ont pas de session : on les
      // laisse répondre eux-mêmes, leur message est plus précis.
      if (!target.redeemOnly && typeof target.isLoggedIn === 'function' && !(await target.isLoggedIn(page))) {
        await state.updateKey(key.code, {
          status: 'pending',
          message: t('runner.key.loginRequired', { target: key.target }),
        });
        klog.warn(t('log.runner.keyPending', { title: key.title, target: key.target }));
        return { status: 'skipped' };
      }

      // On passe la clé entière : certains stores ont besoin de son lien
      // d'activation propre (Legacy Games a une page promo par jeu).
      const res = await withTimeout(
        target.addKey(page, key.code, key),
        config.claimTimeout,
        t('runner.step.redeem', { title: key.title }),
      );
      const done = ['claimed', 'owned'].includes(res.status);
      await state.updateKey(key.code, {
        status: done ? 'redeemed' : res.status === 'dry-run' ? 'pending' : res.status,
        message: res.message,
        // Lien découvert pendant l'activation : mémorisé pour l'interface et
        // les tentatives suivantes.
        ...(res.redeemUrl && !key.redeemUrl ? { redeemUrl: res.redeemUrl } : {}),
      });
      await state.addHistory({
        provider: key.target,
        title: key.title,
        status: res.status,
        message: res.message
          ? t('runner.key.historyEntryMessage', { message: res.message })
          : t('runner.key.historyEntry'),
        code: key.code,
      });
      if (done) {
        klog.info(t('log.runner.keyRedeemed', { title: key.title }));
      } else if (res.status === 'captcha') {
        // Notification + lien qui ouvre le VNC sur la page du code.
        klog.warn(t('log.runner.keyCaptcha', { title: key.title }));
        await attention
          .request(
            key.target,
            'captcha',
            t('runner.key.attentionDetails', { title: key.title }),
            res.url || redeemUrl(key.target, key.code),
          )
          .catch((err) => klog.warn(err.message));
      } else {
        klog.warn(
          res.message
            ? t('log.runner.keyStatusMessage', {
                title: key.title,
                status: t(`status.${res.status}`),
                message: res.message,
              })
            : t('log.runner.keyStatus', { title: key.title, status: t(`status.${res.status}`) }),
        );
        // Clé non activable automatiquement : on l'envoie avec le lien du store
        // pour pouvoir la coller à la main.
        await notifyEvent(
          'failure',
          t('notify.key.title', { title: key.title }),
          [
            t('notify.key.store', { target: key.target || t('common.unknown') }),
            t('notify.key.code', { code: key.code }),
            key.redeemUrl || redeemUrl(key.target, key.code)
              ? t('notify.key.link', { url: key.redeemUrl || redeemUrl(key.target, key.code) })
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }
      return res;
    } catch (err) {
      await state.updateKey(key.code, { status: 'error', message: err.message });
      klog.error(t('log.runner.keyError', { error: err.message }));
      return { status: 'error', message: err.message };
    }
  });
}

/** Active toutes les clés en attente (appelé après un run, ou depuis l'UI). */
export async function redeemPendingKeys({ lock = true } = {}) {
  const pending = await state.keys({ pendingOnly: true });
  if (!pending.length) return [];
  const work = async () => {
    log.info(t('log.runner.keysToRedeem', { count: pending.length }));
    const out = [];
    for (const key of pending) out.push({ key, result: await redeemKey(key) });
    return out;
  };
  return lock ? withLock('redeem', work) : work();
}

/** Run complet sur tous les providers configurés. */
export async function runAll({ claim = true, only = null } = {}) {
  const names = (only ? [only] : config.providers).filter(Boolean);
  const what = `${claim ? 'run' : 'detect'}${only ? `:${only}` : ''}`;

  // Le verrou fait la queue : un clic pendant une autre tâche part juste
  // ensuite. Inutile en revanche d'empiler deux fois le même travail.
  if (isScheduled(what)) {
    log.info(t('log.runner.alreadyScheduled', { what }));
    return {
      results: [],
      report: { claimed: 0, errors: 0, body: t('runner.alreadyScheduled') },
      skipped: true,
    };
  }

  return withLock(what, async () => {
    cancelled = false;
    log.info(t('log.runner.start', {
      mode: claim ? t('runner.mode.claim') : t('runner.mode.detect'),
      providers: names.join(', '),
    }));
    const results = [];
    for (const name of names) {
      if (cancelled) {
        log.warn(t('log.runner.cancelSkip'));
        break;
      }
      try {
        results.push(await runProvider(name, { claim }));
      } catch (err) {
        results.push({ provider: name, status: 'error', error: err.message });
      }
    }

    // Les clés récoltées pendant le run sont activées dans la foulée, sur le
    // store cible (on est déjà sous le verrou, d'où lock: false). Après une
    // annulation on rend la main tout de suite : quelqu'un attend le navigateur.
    if (claim && config.autoRedeemKeys && !cancelled) {
      await redeemPendingKeys({ lock: false }).catch((err) =>
        log.warn(t('log.runner.keyRedeemFailed', { error: err.message })),
      );
    }

    const report = formatReport(results);
    await state.setLastRun({ providers: names, claimed: report.claimed, errors: report.errors, results });
    log.info(t('log.runner.done', { claimed: report.claimed, errors: report.errors }));

    if (claim) {
      // Deux catégories distinctes : le compte rendu du claim, et l'échec.
      if (report.errors > 0) {
        await notifyEvent(
          'failure',
          t('notify.run.errorsTitle', { count: report.errors }),
          withAppLink(report.body),
          { click: attention.appUrl() },
        );
      }
      if (report.claimed > 0 || config.notifyOnNothing) {
        await notifyEvent(
          'claim',
          report.claimed
            ? t('notify.run.claimedTitle', { count: report.claimed })
            : t('notify.run.reportTitle'),
          withAppLink(report.body),
          { click: attention.appUrl() },
        );
      }
      await notifyAvailable(results);
    }
    events.emit('run', { results, report });
    return { results, report };
  });
}

/**
 * Un seul lien dans les notifications : celui de l'interface. Une liste de
 * liens boutique par jeu était pénible à exploiter depuis un téléphone — on
 * ouvre l'appli, et de là les liens utiles sont à un clic.
 */
function withAppLink(body) {
  const link = attention.appUrl();
  return link ? `${body}\n\n${t('notify.run.openApp', { url: link })}` : body;
}

/**
 * Notifie la liste des jeux gratuits repérés (catégorie « available »), en
 * n'annonçant que ceux qui ne sont pas encore réclamés.
 */
async function notifyAvailable(results) {
  const lines = [];
  for (const r of results) {
    const fresh = (r.offers || []).filter((o) => !o.claimedBefore && o.status !== 'owned');
    if (!fresh.length) continue;
    lines.push(`${(r.label || r.provider).toUpperCase()}`);
    for (const o of fresh) lines.push(`  · ${o.title}`);
  }
  if (!lines.length) return;
  await notifyEvent('available', t('notify.available.title'), withAppLink(lines.join('\n')), {
    click: attention.appUrl(),
  });
}

/** Détection seule, pour alimenter l'interface web. */
export const detectAll = (only = null) => runAll({ claim: false, only });

/** État de connexion de chaque provider (une passe navigateur par provider). */
export async function checkLogins(names = config.providers) {
  return withLock('check-logins', async () => {
    const out = {};
    for (const name of names) {
      const provider = getProvider(name);
      if (!provider) continue;
      try {
        out[name] = await withContext(name, async (ctx) => provider.isLoggedIn(await newPage(ctx)));
      } catch (err) {
        log.warn(t('log.runner.checkLoginFailed', { provider: name, error: err.message }));
        out[name] = false;
      }
    }
    return out;
  });
}

export { runProvider };
