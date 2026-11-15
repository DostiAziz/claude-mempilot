
import type {
  ContextConfig,
  Observation,
  SessionSummary,
  TokenEconomics,
  PriorMessages,
} from '../types.js';
import { ModeManager } from '../../domain/ModeManager.js';
import { formatObservationTokenDisplay } from '../TokenCalculator.js';
import { formatHeaderDateTime } from '../../../shared/timeline-formatting.js';
import { formatContextReferenceId } from './id-display.js';

function formatActiveMode(): string {
  const manager = ModeManager.getInstance();
  const mode = manager.getActiveMode();
  return `${mode.name} (${manager.getActiveModeId()})`;
}

export function renderAgentHeader(project: string, headerTime: string = formatHeaderDateTime()): string[] {
  return [
    `# [${project}] recent context, ${headerTime}`,
    `Mode: ${formatActiveMode()}`,
    ''
  ];
}

/**
 * Compact header for agent SessionStart context: replaces the full mode line,
 * 10-emoji legend, and token-savings vanity stats with two scannable lines.
 */
export function renderAgentCompactHeader(
  project: string,
  headerTime: string = formatHeaderDateTime(),
  fetchByIdSupported: boolean = true,
  stats?: { shown: number; collapsed: number },
): string[] {
  const modeId = ModeManager.getInstance().getActiveModeId();
  const detailHint = fetchByIdSupported
    ? 'get_observations([IDs]) | mem-search skill'
    : 'observation_search by title';
  const countPart = stats
    ? `${stats.shown} obs${stats.collapsed > 0 ? ` (${stats.collapsed} collapsed)` : ''}`
    : '';
  const metaParts = [countPart, `Details: ${detailHint}`].filter(Boolean);
  return [
    `# [${project}] recent context (${modeId}), ${headerTime}`,
    metaParts.join(' | '),
    ''
  ];
}

export function renderAgentLegend(fetchByIdSupported: boolean = true): string[] {
  const mode = ModeManager.getInstance().getActiveMode();
  const typeLegendItems = mode.observation_types.map(t => `${t.emoji}${t.id}`).join(' ');

  // Server runtime: ids are UUIDs shown as 8-char display refs, and there is no
  // by-id fetch, so point at the server's search tool instead.
  const fetchLine = fetchByIdSupported
    ? `Fetch details: get_observations([IDs]) | Search: mem-search skill`
    : `Fetch details: observation_search by title (short refs are display-only)`;

  return [
    `Legend: 🎯session ${typeLegendItems}`,
    `Format: ID TIME TYPE TITLE`,
    fetchLine,
    ''
  ];
}

export function renderAgentContextEconomics(
  economics: TokenEconomics,
  config: ContextConfig
): string[] {
  const output: string[] = [];

  const parts: string[] = [
    `${economics.totalObservations} obs (${economics.totalReadTokens.toLocaleString()}t read)`,
    `${economics.totalDiscoveryTokens.toLocaleString()}t work`
  ];

  if (economics.totalDiscoveryTokens > 0) {
    if (config.showSavingsAmount) {
      parts.push(`${economics.savings.toLocaleString()}t saved`);
    }
    if (config.showSavingsPercent) {
      parts.push(`${economics.savingsPercent}% savings`);
    }
  }

  output.push(`Stats: ${parts.join(' | ')}`);
  output.push('');

  return output;
}

export function renderAgentDayHeader(day: string): string[] {
  return [
    `### ${day}`,
  ];
}

function compactTime(time: string): string {
  return time.toLowerCase().replace(' am', 'a').replace(' pm', 'p');
}

export function renderAgentTableRow(
  obs: Observation,
  timeDisplay: string,
  config: ContextConfig,
  duplicateCount?: number,
): string {
  const title = obs.title || 'Untitled';
  const icon = ModeManager.getInstance().getTypeIcon(obs.type);
  const time = timeDisplay ? compactTime(timeDisplay) : '"';
  const refId = formatContextReferenceId(obs.id, config);
  const dupSuffix = duplicateCount && duplicateCount > 1 ? ` (×${duplicateCount})` : '';

  return `${refId} ${time} ${icon} ${title}${dupSuffix}`;
}

export function renderAgentFullObservation(
  obs: Observation,
  timeDisplay: string,
  detailField: string | null,
  config: ContextConfig
): string[] {
  const output: string[] = [];
  const title = obs.title || 'Untitled';
  const icon = ModeManager.getInstance().getTypeIcon(obs.type);
  const time = timeDisplay ? compactTime(timeDisplay) : '"';
  const { readTokens, discoveryDisplay } = formatObservationTokenDisplay(obs, config);
  const refId = formatContextReferenceId(obs.id, config);

  output.push(`**${refId}** ${time} ${icon} **${title}**`);
  if (detailField) {
    output.push(detailField);
  }

  const tokenParts: string[] = [];
  if (config.showReadTokens) {
    tokenParts.push(`~${readTokens}t`);
  }
  if (config.showWorkTokens) {
    tokenParts.push(discoveryDisplay);
  }
  if (tokenParts.length > 0) {
    output.push(tokenParts.join(' '));
  }
  output.push('');

  return output;
}

export function renderAgentSummaryItem(
  summary: { id: number | string; request: string | null },
  formattedTime: string,
  config: Pick<ContextConfig, 'fetchByIdSupported'> = {}
): string[] {
  return [
    `S${formatContextReferenceId(summary.id, config)} ${summary.request || 'Session started'} (${formattedTime})`,
  ];
}

export function renderAgentSummaryField(label: string, value: string | null): string[] {
  if (!value) return [];
  return [`**${label}**: ${value}`, ''];
}

export function renderAgentPreviouslySection(priorMessages: PriorMessages): string[] {
  if (!priorMessages.assistantMessage) return [];

  return [
    '',
    '---',
    '',
    `**Previously**`,
    '',
    `A: ${priorMessages.assistantMessage}`,
    ''
  ];
}

export function renderAgentFooter(
  totalDiscoveryTokens: number,
  totalReadTokens: number,
  fetchByIdSupported: boolean = true
): string[] {
  const workTokensK = Math.round(totalDiscoveryTokens / 1000);
  const accessPath = fetchByIdSupported
    ? 'get_observations([IDs]) or mem-search skill'
    : 'observation_search';
  return [
    '',
    `Access ${workTokensK}k tokens of past work via ${accessPath}.`
  ];
}

export function renderAgentEmptyState(project: string, headerTime: string = formatHeaderDateTime()): string {
  return `# [${project}] recent context, ${headerTime}\nMode: ${formatActiveMode()}\n\nNo previous sessions found.`;
}
