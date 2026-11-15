
import type { ContextConfig, Observation, SessionSummary } from '../types.js';
import { colors } from '../types.js';
import * as Agent from '../formatters/AgentFormatter.js';
import * as Human from '../formatters/HumanFormatter.js';

export function shouldShowSummary(
  config: ContextConfig,
  mostRecentSummary: SessionSummary | undefined,
  mostRecentObservation: Observation | undefined
): boolean {
  if (!config.showLastSummary || !mostRecentSummary) {
    return false;
  }

  const hasContent = !!(
    mostRecentSummary.investigated ||
    mostRecentSummary.learned ||
    mostRecentSummary.completed ||
    mostRecentSummary.next_steps ||
    mostRecentSummary.notes
  );

  if (!hasContent) {
    return false;
  }

  if (mostRecentObservation && mostRecentSummary.created_at_epoch < mostRecentObservation.created_at_epoch) {
    return false;
  }

  return true;
}

function clipSummaryField(value: string | null, maxChars?: number): string | null {
  if (!value || !maxChars || value.length <= maxChars) return value;
  if (maxChars <= 1) return '…';
  return `${value.slice(0, maxChars - 1).trimEnd()}…`;
}

export function renderSummaryFields(
  summary: SessionSummary,
  forHuman: boolean,
  maxFieldChars?: number,
): string[] {
  const output: string[] = [];
  const fields: Array<[string, string | null, string]> = [
    ['Investigated', clipSummaryField(summary.investigated, maxFieldChars), colors.blue],
    ['Learned', clipSummaryField(summary.learned, maxFieldChars), colors.yellow],
    ['Completed', clipSummaryField(summary.completed, maxFieldChars), colors.green],
    ['Next Steps', clipSummaryField(summary.next_steps, maxFieldChars), colors.magenta],
    ['Notes', clipSummaryField(summary.notes ?? null, maxFieldChars), colors.cyan],
  ];

  for (const [label, value, color] of fields) {
    if (forHuman) {
      output.push(...Human.renderHumanSummaryField(label, value, color));
    } else {
      output.push(...Agent.renderAgentSummaryField(label, value));
    }
  }

  return output;
}
