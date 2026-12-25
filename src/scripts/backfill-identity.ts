// Usage (dry run by default — prints the plan and writes a report, changes nothing):
//   TEAMSBUILDER_URL=http://localhost:8080 TEAMSBUILDER_BOT_KEY=... \
//     npx tsx src/scripts/backfill-identity.ts --registry data/player-registry.json --admins data/admins.json --report backfill-report.md
// Add --apply to link the auto-link list (review items are never applied).

import { readFile, writeFile } from 'fs/promises';
import { TeamsBuilderClient, TeamsBuilderError } from '../teams/client.js';
import { planBackfill, formatPlanReport, type KnownAdmin, type Registry } from '../teams/backfill.js';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const registryPath = arg('registry', 'data/player-registry.json')!;
  const adminsPath = arg('admins', 'data/admins.json')!;
  const reportPath = arg('report', 'backfill-report.md')!;
  const apply = process.argv.includes('--apply');

  const client = new TeamsBuilderClient({
    baseUrl: process.env.TEAMSBUILDER_URL ?? '',
    serviceKey: process.env.TEAMSBUILDER_BOT_KEY ?? '',
    timeoutMs: 90_000, // allow a Render cold start
  });

  const registry = JSON.parse(await readFile(registryPath, 'utf-8')) as Registry;
  const players = await client.listPlayers();
  const admins = JSON.parse(await readFile(adminsPath, 'utf-8')) as KnownAdmin[];
  const plan = planBackfill(registry, players, admins);
  const report = formatPlanReport(plan);
  await writeFile(reportPath, report, 'utf-8');
  console.log(report.split('\n').slice(0, 8).join('\n'));
  console.log(`Full report: ${reportPath}`);

  if (!apply) {
    console.log('Dry run — nothing changed. Re-run with --apply to link the auto-link list.');
    return;
  }
  let ok = 0;
  for (const l of plan.link) {
    try {
      await client.link(l.playerId, l.whatsappId, l.matchedNames.find(n => n !== l.playerName));
      ok++;
    } catch (e) {
      const msg = e instanceof TeamsBuilderError ? `${e.status} ${e.message}` : String(e);
      console.error(`FAILED ${l.playerName} (#${l.playerId}) ← ${l.whatsappId}: ${msg}`);
    }
  }
  console.log(`Linked ${ok}/${plan.link.length}.`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
