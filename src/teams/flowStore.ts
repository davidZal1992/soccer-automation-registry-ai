import { readFile, mkdir } from 'fs/promises';
import writeFile from 'write-file-atomic';
import { join } from 'path';
import type { LinkSuggestion } from './resolve.js';

const DATA_DIR = './data';
const FILE = 'teams-flow.json';

export interface TeamsFlowState {
  weekOf: string | null;
  linkMsg: { id: string; links: LinkSuggestion[] } | null; // 👍 here confirms links, then generates
  teamsMsg: {
    id: string; // latest teams message — 👍 sends; older ones are ignored
    attempt: number;
    playerIds: number[]; // who was split — 👍 is refused once the list no longer has exactly these players
    playersText: string; // exactly what 👍 sends to the players group
    sent: boolean;
  } | null;
  sentCount: number; // teams messages already sent to the players group this week
  attempts: number;
}

export function emptyFlowState(weekOf: string | null = null): TeamsFlowState {
  return { weekOf, linkMsg: null, teamsMsg: null, sentCount: 0, attempts: 0 };
}

export async function loadFlowState(): Promise<TeamsFlowState> {
  try {
    return { ...emptyFlowState(), ...(JSON.parse(await readFile(join(DATA_DIR, FILE), 'utf-8')) as TeamsFlowState) };
  } catch {
    return emptyFlowState();
  }
}

export async function saveFlowState(state: TeamsFlowState): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(join(DATA_DIR, FILE), JSON.stringify(state, null, 2), 'utf-8');
}
