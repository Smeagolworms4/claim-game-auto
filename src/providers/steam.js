import { config } from '../config.js';
import { makeLogger } from '../logger.js';
import { t } from '../i18n.js';
import { anyVisible, sleep } from '../browser.js';

const log = makeLogger('steam');

const SEARCH =
  'https://store.steampowered.com/search/?maxprice=free&specials=1&ndl=1';
// Même recherche, en JSON : c'est elle qui pagine (la page HTML s'arrête à la
// première fournée) et qui permet d'ignorer les filtres de contenu du compte.
const SEARCH_API = 'https://store.steampowered.com/search/results/';
const APPDETAILS = 'https://store.steampowered.com/api/appdetails';

export default {
  name: 'steam',
  label: 'Steam',
  loginUrl: 'https://store.steampowered.com/login/',
  homeUrl: 'https://store.steampowered.com/',

  async isLoggedIn(page) {
    await page.goto('https://store.steampowered.com/', { waitUntil: 'domcontentloaded' });
    await sleep(1500);
    return anyVisible(page, ['#account_pulldown', 'a[href*="/account/"]'], { timeout: 6000 });
  },

  /**
   * Steam n'a pas de "jeu gratuit de la semaine" : ce sont des promos
   * "free to keep" ponctuelles, qui apparaissent dans la recherche
   * prix=gratuit + promotions en cours.
   *
   * Seules ces promos à durée limitée nous intéressent : un jeu gratuit en
   * permanence (free-to-play) n'a rien à réclamer, il s'installe et voilà.
   * D'où la vérification du prix : un « free to keep » est un jeu payant
   * affiché à -100 %, un F2P n'a tout simplement pas de prix.
   */
  async list(page) {
    await page.goto(`${SEARCH}&cc=${config.country}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#search_resultsRows', { timeout: 20000 }).catch(() => {});

    const seen = new Map();
    const add = (o) => {
      if (o && !seen.has(o.id)) seen.set(o.id, o);
    };

    const rows = await page
      .$$eval('#search_resultsRows a[data-ds-appid], #search_resultsRows a[data-ds-packageid]', extractRows)
      .catch(() => []);
    for (const raw of rows) add(normalizeRow(raw));
    // La page HTML ne rend que la première fournée : la suite se demande en
    // JSON. `ignore_preferences` évite qu'un jeu violent ou adulte soit filtré
    // par les préférences du compte et passe donc inaperçu.
    for (const o of await searchMore(page)) add(o);

    const verified = await keepLimitedTimeFree(page, [...seen.values()]);

    // Jeux ajoutés à la main (réglage « jeux Steam à surveiller ») : une promo
    // très courte peut ne pas remonter dans la recherche. Ils passent par la
    // même règle — un free-to-play ou une promo terminée est écarté.
    for (const entry of config.steamExtraApps) {
      const appid = String(entry).match(/(\d{3,})/)?.[1];
      if (!appid || seen.has(`app-${appid}`)) continue;
      const info = await appInfo(page, appid);
      const discount = Number(info?.price_overview?.discount_percent || 0);
      if (info && discount < 100) {
        log.info(t('log.steam.notOnSale', { title: info.name || appid }));
        continue;
      }
      verified.push({
        id: `app-${appid}`,
        appid,
        title: info?.name || t('provider.steam.appTitle', { appid }),
        url: `https://store.steampowered.com/app/${appid}/`,
        manual: true,
      });
    }

    // Packages forcés par l'utilisateur (STEAM_EXTRA_SUBIDS) : on ne peut rien
    // vérifier sur un subid, il est pris tel quel.
    for (const subid of config.steamExtraSubids) {
      verified.push({
        id: `sub-${subid}`,
        subid,
        title: t('provider.steam.packageTitle', { subid }),
        url: `https://store.steampowered.com/sub/${subid}/`,
        manual: true,
      });
    }
    return verified;
  },

  /** Active une clé produit Steam (page « Activer un produit »). */
  async addKey(page, code) {
    if (config.dryRun) return { status: 'dry-run' };

    await page.goto('https://store.steampowered.com/account/registerkey', {
      waitUntil: 'domcontentloaded',
    });
    const field = page.locator('#product_key').first();
    if (!(await field.isVisible({ timeout: 8000 }).catch(() => false))) {
      return { status: 'error', message: t('provider.steam.redeemPageUnreachable') };
    }

    await field.fill(code);
    await page.locator('#accept_ssa').check().catch(() => {});
    await page.locator('#register_btn').click().catch(() => {});
    await sleep(5000);

    const body = (await page.locator('body').innerText().catch(() => '')) || '';
    if (/activation complete|activé avec succès|a été ajouté/i.test(body)) return { status: 'claimed' };
    if (/already|déjà/i.test(body)) return { status: 'owned', message: t('provider.steam.alreadyActivated') };
    if (/invalid|invalide/i.test(body)) return { status: 'error', message: t('provider.steam.invalidKey') };
    return { status: 'unknown', message: body.replace(/\s+/g, ' ').slice(0, 120) };
  },

  async claim(page, offer) {
    if (config.dryRun) return { status: 'dry-run' };

    // Activation directe par subid (pas de page à parser).
    if (offer.subid) return addFreeLicense(page, offer.subid);

    await page.goto(offer.url, { waitUntil: 'domcontentloaded' });
    await passAgeGate(page);

    if (await page.locator('.game_area_already_owned').first().isVisible({ timeout: 3000 }).catch(() => false)) {
      return { status: 'owned' };
    }

    // Une promo "free to keep" expose un formulaire d'ajout de licence gratuite.
    // Ce <form> ne contient plus que des champs cachés (hauteur nulle, donc
    // jamais "visible" au sens Playwright) : le bouton « Ajouter au compte »
    // vit à côté et poste en JavaScript. On lit donc le subid dans le
    // formulaire et on poste nous-mêmes, comme pour STEAM_EXTRA_SUBIDS.
    const subid = await page
      .locator('form[action*="addfreelicense"] input[name="subid"]')
      .first()
      .getAttribute('value', { timeout: 5000 })
      .catch(() => null);
    if (!subid) {
      return { status: 'skipped', message: t('provider.steam.notKeepable') };
    }

    log.debug(t('log.steam.subid', { title: offer.title, subid }));
    // La page du jeu est la source de vérité pour confirmer l'ajout : plus
    // fiable que la page du package, qui redirige souvent.
    return addFreeLicense(page, subid, { referer: page.url(), verifyUrl: offer.url });
  },
};

/**
 * Extracteur exécuté dans la page : on ne remonte que les attributs bruts, la
 * mise en forme se fait côté Node pour n'avoir qu'une implémentation.
 */
function extractRows(rows) {
  return rows.map((a) => ({
    appid: a.getAttribute('data-ds-appid'),
    packageid: a.getAttribute('data-ds-packageid'),
    bundleid: a.getAttribute('data-ds-bundleid'),
    title: (a.querySelector('.title')?.textContent || '').trim(),
    href: a.href,
  }));
}

/**
 * Une ligne de résultat peut être un jeu, un package (plusieurs jeux d'un
 * coup) ou un bundle. Les deux premiers s'activent ; les bundles n'ont pas de
 * licence gratuite à ajouter, on les laisse de côté.
 */
function normalizeRow(raw) {
  // Un package liste ses jeux dans data-ds-appid : c'est le packageid qui
  // compte, sinon on tenterait le claim sur le mauvais objet.
  if (raw.packageid) {
    return {
      id: `sub-${raw.packageid}`,
      subid: raw.packageid,
      title: raw.title || `Package ${raw.packageid}`,
      url: raw.href || `https://store.steampowered.com/sub/${raw.packageid}/`,
    };
  }
  if (raw.bundleid) return null;
  const appid = String(raw.appid || '').split(',')[0];
  if (!appid) return null;
  return {
    id: `app-${appid}`,
    appid,
    title: raw.title || `App ${appid}`,
    url: raw.href || `https://store.steampowered.com/app/${appid}/`,
  };
}

/** Lignes supplémentaires : la page HTML s'arrête à la première fournée. */
async function searchMore(page, { pages = 3, count = 50 } = {}) {
  const lang = config.locale.split('-')[0];
  const out = [];

  for (let start = 0; start < pages * count; start += count) {
    let data = null;
    try {
      const res = await page.request.get(
        `${SEARCH_API}?query&start=${start}&count=${count}&maxprice=free&specials=1&ndl=1` +
          `&infinite=1&ignore_preferences=1&cc=${config.country}&l=${lang}`,
        { timeout: 20000 },
      );
      if (!res.ok()) break;
      data = await res.json();
    } catch (err) {
      log.debug(t('log.steam.searchUnavailable', { error: err.message }));
      break;
    }
    const html = data?.results_html || '';
    if (!html.trim()) break;
    out.push(...parseSearchHtml(html));
    if (out.length >= Number(data.total_count || 0)) break;
  }
  return out;
}

/** Les lignes renvoyées par la recherche JSON sont du HTML généré, sans DOM. */
function parseSearchHtml(html) {
  const offers = [];
  for (const [, tag] of html.matchAll(/<a\b([^>]*)>/g)) {
    const attr = (name) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] || null;
    const appid = attr('data-ds-appid');
    const packageid = attr('data-ds-packageid');
    const bundleid = attr('data-ds-bundleid');
    if (!appid && !packageid && !bundleid) continue;
    const href = attr('href');
    // Le titre suit l'ancre : on le récupère sur le fragment qui la suit.
    const after = html.slice(html.indexOf(tag) + tag.length);
    const title = after.match(/<span class="title">([^<]*)</)?.[1] || '';
    const offer = normalizeRow({ appid, packageid, bundleid, title: decodeEntities(title), href });
    if (offer) offers.push(offer);
  }
  return offers;
}

const decodeEntities = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

/**
 * Ne garde que les offres à durée limitée. Un jeu payant offert affiche un
 * prix barré à -100 % ; un jeu gratuit en permanence (free-to-play) n'a pas de
 * prix du tout — il n'y a rien à « réclamer », donc rien à annoncer.
 */
async function keepLimitedTimeFree(page, offers) {
  const apps = offers.filter((o) => o.appid);
  if (!apps.length) return offers;

  const prices = await appPrices(page, apps.map((o) => o.appid));
  const kept = [];
  for (const offer of offers) {
    // Packages : rien à vérifier (la recherche les a déjà filtrés sur
    // « promotion en cours + prix gratuit »).
    if (!offer.appid) {
      kept.push(offer);
      continue;
    }
    const price = prices.get(offer.appid);
    // Prix illisible (API muette, jeu retiré du store…) : dans le doute on
    // garde, le claim tranchera — il n'y a pas de licence à ajouter sur un F2P.
    if (price === undefined) {
      kept.push(offer);
      continue;
    }
    if (price === null) {
      log.debug(t('log.steam.alwaysFree', { title: offer.title }));
      continue;
    }
    if (price.discount < 100) {
      log.debug(t('log.steam.discountTooLow', { title: offer.title, discount: price.discount }));
      continue;
    }
    kept.push({ ...offer, discount: price.discount, price: price.initial });
  }
  return kept;
}

/**
 * Prix courant de plusieurs jeux.
 * Map appid → { discount } · null si le jeu est gratuit en permanence ·
 * absent si Steam n'a rien répondu d'exploitable.
 */
async function appPrices(page, appids) {
  const out = new Map();
  const lang = config.locale.split('-')[0];

  // Steam limite les appels : on demande par paquets plutôt qu'un par jeu.
  for (let i = 0; i < appids.length; i += 40) {
    const batch = appids.slice(i, i + 40);
    try {
      const res = await page.request.get(
        `${APPDETAILS}?appids=${batch.join(',')}&cc=${config.country}&l=${lang}&filters=price_overview`,
        { timeout: 20000 },
      );
      if (!res.ok()) continue;
      const data = await res.json();
      for (const [appid, entry] of Object.entries(data || {})) {
        if (!entry?.success) continue;
        const price = entry.data?.price_overview;
        // `data: []` = pas de prix = free-to-play.
        out.set(appid, price ? { discount: Number(price.discount_percent || 0), initial: price.initial } : null);
      }
    } catch (err) {
      log.debug(t('log.steam.pricesUnavailable', { error: err.message }));
    }
  }
  return out;
}

/** Fiche d'un jeu ajouté à la main : son nom, et s'il est offert en ce moment. */
async function appInfo(page, appid) {
  const lang = config.locale.split('-')[0];
  try {
    const res = await page.request.get(
      `${APPDETAILS}?appids=${appid}&cc=${config.country}&l=${lang}&filters=basic,price_overview`,
      { timeout: 20000 },
    );
    if (!res.ok()) return null;
    const entry = (await res.json())?.[appid];
    if (!entry?.success) return null;
    return entry.data || null;
  } catch (err) {
    log.debug(t('log.steam.appUnavailable', { appid, error: err.message }));
    return null;
  }
}

/**
 * POST direct sur l'endpoint d'activation (STEAM_EXTRA_SUBIDS et promos
 * « free to keep »). C'est exactement ce que fait le bouton du site.
 */
async function addFreeLicense(page, subid, { referer = null, verifyUrl = null } = {}) {
  // Sans referer fourni, on n'est pas forcément sur un domaine Steam : on passe
  // par la boutique pour disposer des cookies de session.
  if (!referer) {
    await page.goto('https://store.steampowered.com/', { waitUntil: 'domcontentloaded' });
  }
  const cookies = await page.context().cookies('https://store.steampowered.com');
  const sessionid = cookies.find((c) => c.name === 'sessionid')?.value;
  if (!sessionid) return { status: 'error', message: t('provider.steam.noSessionId') };

  const res = await page.request.post(
    `https://store.steampowered.com/freelicense/addfreelicense/${subid}`,
    {
      form: { ajax: 'true', sessionid },
      headers: {
        referer: referer || `https://store.steampowered.com/sub/${subid}/`,
        'x-requested-with': 'XMLHttpRequest',
        origin: 'https://store.steampowered.com',
      },
    },
  );
  if (!res.ok()) return { status: 'error', message: `HTTP ${res.status()}` };

  const body = await res.text();
  // Steam limite à ~50 activations par heure.
  if (/rate limit|too many/i.test(body)) return { status: 'error', message: t('provider.steam.rateLimit') };

  // La réponse est un JSON avare : `[]` sur un ajout réussi, un objet
  // { success, rgFailedPackages } quand Steam a quelque chose à dire. Seul un
  // refus explicite est concluant — sinon on relit la page du jeu.
  let data = null;
  try {
    data = JSON.parse(body);
  } catch {
    /* Steam renvoie parfois un fragment HTML */
  }
  if (data && !Array.isArray(data)) {
    if (data.success === 1 || data.rgSuccessfullyAddedPackages?.length) {
      return { status: 'claimed', message: t('provider.steam.subClaimed', { subid }) };
    }
    if (data.rgFailedPackages?.length) {
      return { status: 'unknown', message: t('provider.steam.subRefused', { subid }) };
    }
  }

  // Vérification sur la page : c'est elle qui fait foi.
  return (await ownsSub(page, subid, verifyUrl))
    ? { status: 'claimed', message: t('provider.steam.subClaimed', { subid }) }
    : { status: 'unknown', message: t('provider.steam.subUnconfirmed', { subid }) };
}

/** Vérifie que la licence est bien détenue par le compte. */
async function ownsSub(page, subid, verifyUrl = null) {
  // Liste des licences du compte : la seule source qui vaille pour un package
  // sans page lisible (la page /sub/ redirige souvent vers celle du jeu).
  if (await ownsPackage(page, subid)) return true;

  // Cette liste est mise en cache côté Steam : un ajout tout frais peut ne pas
  // encore y figurer, d'où la relecture de la page du jeu avant de conclure.
  const url = verifyUrl || `https://store.steampowered.com/sub/${subid}/`;
  await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await passAgeGate(page);
  await sleep(1500);
  if (await page.locator('.game_area_already_owned').first().isVisible({ timeout: 5000 }).catch(() => false)) {
    return true;
  }
  const body = (await page.locator('body').innerText().catch(() => '')) || '';
  return /dans votre bibliothèque|in your Steam library/i.test(body);
}

/** true / false selon les licences du compte, null si la liste est illisible. */
async function ownsPackage(page, subid) {
  try {
    const res = await page.request.get('https://store.steampowered.com/dynamicstore/userdata/');
    if (!res.ok()) return null;
    const data = await res.json();
    if (!Array.isArray(data.rgOwnedPackages)) return null;
    return data.rgOwnedPackages.includes(Number(subid));
  } catch {
    return null;
  }
}

async function passAgeGate(page) {
  if (!page.url().includes('agecheck')) return;
  await page.selectOption('#ageYear', '1990').catch(() => {});
  await page
    .locator('#view_product_page_btn, a:has-text("Voir la page"), a:has-text("View Page")')
    .first()
    .click()
    .catch(() => {});
  await sleep(2000);
}
