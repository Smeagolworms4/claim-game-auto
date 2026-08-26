import { config } from './config.js';
import { makeLogger } from './logger.js';
import { t } from './i18n.js';
import { launchContext, newPage } from './browser.js';
import { getProvider } from './providers/index.js';
import { acquireWhenFree, release, isBusy, current } from './lock.js';
import { cancel as cancelRun } from './runner.js';
import * as vnc from './vnc.js';

const log = makeLogger('login');

// Session de connexion manuelle : on ouvre un navigateur visible dans le Xvfb,
// l'utilisateur se logue (mot de passe + 2FA) via noVNC, puis on ferme
// proprement pour que le profil soit écrit sur le volume.
let session = null;

export const isActive = () => Boolean(session);

export function status() {
  if (!session) return { active: false, vnc: vnc.status() };
  return {
    active: true,
    provider: session.provider,
    label: session.label,
    startedAt: session.startedAt,
    vnc: vnc.status(),
  };
}

export async function start(name, { url = null, entry = null } = {}) {
  const provider = getProvider(name);
  if (!provider) throw new Error(t('error.unknownProvider', { provider: name }));
  if (session) throw new Error(t('error.sessionAlreadyOpen', { provider: session.provider }));

  // Prendre la main est prioritaire : si un passage tourne (et c'est le cas
  // typique — c'est lui qui s'est fait bloquer par un captcha), on l'interrompt
  // au lieu de répondre « occupé ». Sans ça, le lien de déblocage était
  // inutilisable précisément au moment où il servait.
  if (isBusy()) {
    log.info(t('log.login.interrupt', { what: current()?.what, provider: name }));
    cancelRun();
  }
  const done = await acquireWhenFree(`login:${name}`, { timeout: 90_000 });
  try {
    await vnc.start();
    const context = await launchContext(name, { headless: false });
    const page = await newPage(context);
    // Sur un déblocage, on atterrit là où ça a coincé : résoudre le Turnstile
    // sur cette page dépose le cookie cf_clearance dans le profil, ce qui
    // débloque aussi les passages headless suivants.
    if (entry && typeof provider.prepareUnlock === 'function') {
      // Le store sait rejouer ce que l'automatisation avait déjà franchi, pour
      // déposer l'utilisateur pile sur le blocage.
      await provider
        .prepareUnlock(page, entry)
        .catch((err) => log.warn(t('log.login.prepareUnlockFailed', { error: err.message })));
    } else if (url) {
      await page.goto(url, { waitUntil: 'domcontentloaded' }).catch((err) => {
        log.warn(t('log.login.navUnlockFailed', { error: err.message }));
      });
    } else if (typeof provider.openLogin === 'function') {
      // Certains stores (GOG) référencent une URL OAuth qui change : on la fait
      // produire par le site plutôt que de la coder en dur.
      await provider.openLogin(page).catch((err) => log.warn(t('log.login.openLoginFailed', { error: err.message })));
    } else {
      await page.goto(provider.loginUrl, { waitUntil: 'domcontentloaded' }).catch((err) => {
        log.warn(t('log.login.navLoginFailed', { error: err.message }));
      });
    }

    session = {
      provider: name,
      label: provider.label,
      context,
      page,
      startedAt: new Date().toISOString(),
      release: done,
    };
    log.info(t('log.login.opened', { label: provider.label, port: config.novncPort }));
    return status();
  } catch (err) {
    release(`login:${name}`);
    throw err;
  }
}

/** Ferme la session et vérifie si la connexion a bien été établie. */
export async function finish({ stopVnc = true } = {}) {
  if (!session) return { active: false, loggedIn: null };
  const { provider, context, page, release: done } = session;

  let loggedIn = null;
  try {
    loggedIn = await getProvider(provider).isLoggedIn(page);
  } catch (err) {
    log.warn(t('log.login.checkFailed', { error: err.message }));
  }

  await context.close().catch(() => {});
  session = null;
  done();
  if (stopVnc) vnc.stop();

  log.info(t('log.login.closed', { provider, loggedIn }));
  return { active: false, provider, loggedIn };
}

export function keepAlive() {
  if (session) vnc.resetIdle();
}
