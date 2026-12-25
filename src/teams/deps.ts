import type { WASocket } from '@whiskeysockets/baileys';
import { config } from '../config/env.js';
import { teamsBuilderClientFromEnv } from './playerCache.js';
import type { TeamsFlowDeps } from './flow.js';

export function teamsFlowDeps(sock: WASocket): TeamsFlowDeps {
  return {
    sock,
    client: teamsBuilderClientFromEnv(),
    managersJid: config.groupJids.managers,
    playersJid: config.groupJids.players,
  };
}
