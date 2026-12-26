// Usage (dry run by default — prints the plan and writes a report, changes nothing):
//   TEAMSBUILDER_URL=http://localhost:8080 TEAMSBUILDER_BOT_KEY=... \
//     npx tsx src/scripts/backfill-identity.ts --registry data/player-registry.json --admins data/admins.json --report backfill-report.md
// The dry run also writes <report>.json. After a person has checked it (delete any wrong entry), run with
//   --apply --plan backfill-report.md.json
// Only entries in that file that still match are linked; review items are never applied.

import { readFile, writeFile } from 'fs/promises';
import { TeamsBuilderClient, TeamsBuilderError } from '../teams/client.js';
import { planBackfill, formatPlanReport, type KnownAdmin, type LinkProposal, type Registry } from '../teams/backfill.js';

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
  const planPath = arg('plan');
  if (apply && !planPath) throw new Error('--apply needs --plan <reviewed file from the dry run>');
  if (!apply) {
    await writeFile(reportPath, report, 'utf-8');
    await writeFile(`${reportPath}.json`, JSON.stringify(plan.link, null, 2), 'utf-8');
  }
  console.log(report.split('\n').slice(0, 8).join('\n'));

  if (!apply) {
    console.log(`Dry run — nothing changed. Check ${reportPath}, then: --apply --plan ${reportPath}.json`);
    return;
  }
  let ok = 0;
  const reviewed = JSON.parse(await readFile(planPath!, 'utf-8')) as LinkProposal[];
  const links = plan.link.filter(l => reviewed.some(r => r.playerId === l.playerId && r.whatsappId === l.whatsappId));
  for (const l of links) {
    try {
      await client.link(l.playerId, l.whatsappId, l.matchedNames.find(n => n !== l.playerName));
      ok++;
    } catch (e) {
      const msg = e instanceof TeamsBuilderError ? `${e.status} ${e.message}` : String(e);
      console.error(`FAILED ${l.playerName} (#${l.playerId}) ← ${l.whatsappId}: ${msg}`);
    }
  }
  console.log(`Linked ${ok}/${reviewed.length} reviewed.`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
