// Acceptance 2: the dataset list the QA surface reads is exactly the set the platform
// published through bootstrap (today both contain only the demo dataset "Test").
import { check, freshDataDir, launchApp, loginIfNeeded, reportChecks, say, status } from './lib.mjs';

const dataDir = process.env.DATA_DIR || freshDataDir('dataset-parity');
say(`dataDir=${dataDir}`);
const { app, page } = await launchApp(dataDir);
const settled = await loginIfNeeded(page);
const current = settled || (await status(page));
check('logged in (live)', current.state === 'live', current.state);

// listRagDatasets is the IPC the knowledge-qa picker and the settings pane both read.
const probe = await page.evaluate(async () => {
  const listed = await window.sparkii.listRagDatasets();
  const platform = await window.sparkii.platformStatus();
  return {
    ok: listed.ok,
    error: listed.error || null,
    ids: (listed.datasets || []).map((dataset) => dataset.id).sort(),
    platformIds: (platform.datasets || []).map((dataset) => dataset.id).sort(),
  };
});
say('probe:', JSON.stringify(probe));
check('dataset probe succeeded', probe.ok === true, probe.error || '');
check('QA dataset ids === platformStatus dataset ids',
  JSON.stringify(probe.ids) === JSON.stringify(probe.platformIds),
  `qa=${probe.ids.join(',')} platform=${probe.platformIds.join(',')}`);
await app.close();
reportChecks('11-dataset-parity');
