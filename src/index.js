import { Cron } from 'croner';
import { config, applySettings } from './config.js';
import { log } from './logger.js';
import { t } from './i18n.js';
import { runAll, detectAll } from './runner.js';
import { allNames } from './providers/index.js';
import * as state from './state.js';
import * as loginSession from './login.js';
import * as vnc from './vnc.js';
import * as attention from './attention.js';
import { startWebServer, onReschedule } from './web/server.js';

const [, , cmd = 'daemon', arg] = process.argv;

const usage = () => console.log(t('cli.usage', { providers: allNames.join(', ') }));

async function main() {
  // Les réglages enregistrés depuis l'interface surchargent .env : la langue en
  // fait partie, donc tout ce qui suit parle déjà la bonne.
  applySettings(await state.settings());

  switch (cmd) {
    case 'run': {
      const { report } = await runAll({ claim: true, only: arg || null });
      console.log(report.body);
      process.exit(report.errors ? 1 : 0);
      break;
    }

    case 'detect': {
      const { results } = await detectAll(arg || null);
      for (const r of results) {
        const etat = t(`status.${r.status}`);
        console.log(`\n${(r.label || r.provider).toUpperCase()} — ${etat}${r.reason ? ` (${r.reason})` : ''}`);
        for (const o of r.offers || []) {
          console.log(`  · ${o.title}${o.claimedBefore ? t('cli.alreadyHandled') : ''}`);
        }
      }
      break;
    }

    case 'login': {
      if (!arg) return usage();
      await loginSession.start(arg);
      log.info(t('log.login.openVnc', { port: config.novncPort }));
      log.info(t('log.login.ctrlC'));
      await new Promise((resolve) => process.on('SIGINT', resolve));
      const res = await loginSession.finish();
      log.info(res.loggedIn ? t('log.login.connected') : t('log.login.notConfirmed'));
      break;
    }

    case 'status': {
      const st = await state.stats();
      console.log(JSON.stringify(st, null, 2));
      break;
    }

    case 'daemon': {
      if (config.webEnabled) startWebServer();

      // Deux planifications distinctes : le claim, et le simple rafraîchissement
      // de la liste des jeux (utile pour être notifié des nouveautés sans agir).
      const jobs = { claim: null, detect: null };

      const schedule = (kind, pattern) => {
        jobs[kind]?.stop();
        jobs[kind] = null;
        // Le libellé de la planification suit la langue configurée, comme le
        // reste du journal.
        const quoi = t(`schedule.${kind}`);
        if (!pattern || !String(pattern).trim()) {
          log.info(t('log.daemon.scheduleOff', { kind: quoi }));
          return;
        }
        const task = () =>
          (kind === 'claim' ? runAll({ claim: true }) : detectAll()).catch((err) =>
            log.error(t('log.daemon.scheduledRunFailed', { kind: quoi, error: err.message })),
          );
        try {
          jobs[kind] = new Cron(pattern, { timezone: config.timezone }, task);
          log.info(
            t('log.daemon.scheduled', {
              kind: quoi,
              pattern,
              timezone: config.timezone,
              next: jobs[kind].nextRun()?.toISOString(),
            }),
          );
        } catch (err) {
          log.error(t('log.daemon.cronInvalid', { kind: quoi, pattern, error: err.message }));
        }
      };

      schedule('claim', config.cron);
      schedule('detect', config.cronDetect);
      onReschedule(({ cron, cronDetect }) => {
        schedule('claim', cron);
        schedule('detect', cronDetect);
      });
      log.info(t('log.daemon.providers', {
        providers: config.providers.join(', '),
        browser: config.browser,
        headless: config.headless,
      }));

      if (config.runOnStart) {
        runAll({ claim: true }).catch((err) =>
          log.error(t('log.daemon.initialRunFailed', { error: err.message })),
        );
      } else {
        // Alimente l'interface web dès le démarrage sans rien réclamer.
        detectAll().catch((err) => log.warn(t('log.daemon.initialDetectFailed', { error: err.message })));
      }

      // Rappels : on repasse toutes les 30 min, la relance elle-même n'a lieu
      // qu'après le délai configuré (ATTENTION_REMIND).
      const reminder = setInterval(
        () => attention.remindPending().catch((err) => log.warn(t('log.daemon.remindFailed', { error: err.message }))),
        30 * 60 * 1000,
      );

      const bye = async () => {
        clearInterval(reminder);
        log.info(t('log.daemon.stopping'));
        jobs.claim?.stop();
        jobs.detect?.stop();
        await loginSession.finish().catch(() => {});
        vnc.shutdown();
        process.exit(0);
      };
      process.on('SIGINT', bye);
      process.on('SIGTERM', bye);
      break;
    }

    default:
      usage();
  }
}

main().catch((err) => {
  log.error(err.stack || err.message);
  process.exit(1);
});
