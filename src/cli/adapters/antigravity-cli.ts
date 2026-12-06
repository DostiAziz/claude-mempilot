import { appendFileSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { PlatformAdapter, HookResult, NormalizedHookInput } from '../types.js';
import { AdapterRejectedInput, isValidCwd } from './errors.js';
import { contentToText, extractLastMessage, findLastJsonlEntryBackward } from '../../shared/transcript-parser.js';
import { logger } from '../../utils/logger.js';
import { expandHomeDirectory, extractFilePaths } from './codex-file-context.js';

/**
 * Antigravity CLI (`agy`) hook contract.
 *
 * Antigravity is a Go binary that speaks protobuf, not the Claude Code hook
 * envelope. Both sides of a command hook are protojson:
 *
 *  - stdin is a protojson `exa.hooks_pb.HookArgs`: a `common` block plus a
 *    oneof naming the event (`preToolHookArgs`, `postInvocationHookArgs`, ...).
 *    There is no `hook_event_name`, `session_id`, `tool_name`, or `cwd` field
 *    anywhere in the binary — the earlier Claude-Code-shaped keys never
 *    matched anything.
 *  - stdout is unmarshalled into the result message for the firing event, and
 *    protojson REJECTS unknown fields. Emitting `{"continue":true,
 *    "suppressOutput":true}` fails every hook with
 *      failed to unmarshal result from hook ... unknown field "continue"
 *    which Antigravity surfaces as a hard tool failure, so every Bash/Read in
 *    the host session errors out until the hook stops saying "continue".
 *
 * The result messages (third_party/jetski/hooks_pb/hooks.proto) are the whole
 * output vocabulary:
 *
 *   SessionStart    SessionStartHookResult    injectSteps
 *   PreInvocation   PreInvocationHookResult   injectSteps
 *   PostInvocation  PostInvocationHookResult  injectSteps, terminationBehavior
 *   PreToolUse      PreToolHookResult         decision, reason, overwrite,
 *                                             permissionOverrides
 *   PostToolUse     PostToolHookResult        (no fields at all)
 *   Stop            StopHookResult            decision, reason
 *
 * `{}` unmarshals cleanly into every one of them — but on PreToolUse it is a
 * DENY, not a no-op. Per the binary's own schema text, `decision` is "'allow'
 * to proceed, 'deny' to block, 'ask' to request user confirmation", and
 * `reason` is "required if decision is not 'allow'". An omitted `decision` is
 * proto3's empty string, which is not 'allow', so an empty PreToolHookResult
 * blocks the tool with a blank reason ("tool call denied by pre-tool hook: ").
 * PreToolUse must therefore say `{"decision":"allow"}` explicitly.
 *
 * That is why the host event matters and the internal event is not enough:
 * `observation` fires on PreToolUse (needs `decision`), PostToolUse (accepts NO
 * field whatsoever) and PostInvocation, so one payload cannot serve all three.
 */

type AnyRecord = Record<string, any>;

/** Internal events whose Antigravity result message accepts `injectSteps`. */
const CONTEXT_INJECT_EVENTS = new Set(['context', 'session-init']);

/** HookArgs oneof key (camelCase and proto snake_case) -> Antigravity event. */
const HOOK_ARGS_ONEOF: ReadonlyArray<readonly [string, string, string]> = [
  ['preToolHookArgs', 'pre_tool_hook_args', 'PreToolUse'],
  ['postToolHookArgs', 'post_tool_hook_args', 'PostToolUse'],
  ['preInvocationHookArgs', 'pre_invocation_hook_args', 'PreInvocation'],
  ['postInvocationHookArgs', 'post_invocation_hook_args', 'PostInvocation'],
  ['stopHookArgs', 'stop_hook_args', 'Stop'],
  ['sessionStartHookArgs', 'session_start_hook_args', 'SessionStart'],
];

const ANSI_REGEX = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

function stripAnsi(value: string): string {
  return value.replace(ANSI_REGEX, '');
}

function pick(source: AnyRecord | undefined, ...keys: string[]): any {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * Opt-in raw-payload capture. The HookArgs shape above was read out of the
 * `agy` binary's embedded descriptor rather than observed live, so leave a way
 * to confirm it against a real session without another binary dig:
 * CLAUDE_MEM_DEBUG_HOOK_INPUT=1 appends every raw payload to
 * ~/.claude-mem/logs/antigravity-hook-input.jsonl. Never allowed to throw — a
 * debug aid must not be able to break the hook it is instrumenting.
 */
function captureRawInput(raw: unknown): void {
  if (process.env.CLAUDE_MEM_DEBUG_HOOK_INPUT !== '1') return;
  try {
    const dir = join(homedir(), '.claude-mem', 'logs');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'antigravity-hook-input.jsonl'), JSON.stringify(raw) + '\n');
  } catch {
    // debug-only path
  }
}

/**
 * Resolve the Antigravity event plus its inner args block. Handles the nested
 * protojson form (`{common, preToolHookArgs}`) and a flattened form (common +
 * inner merged into one object), and still honours the legacy
 * `hook_event_name` key so older fixtures and non-Antigravity callers keep
 * working.
 */
function resolveEvent(r: AnyRecord): { event: string | undefined; inner: AnyRecord } {
  for (const [camel, snake, event] of HOOK_ARGS_ONEOF) {
    const args = pick(r, camel, snake);
    if (args !== undefined) {
      return { event, inner: typeof args === 'object' ? args : {} };
    }
  }

  const declared: string | undefined = pick(r, 'hook_event_name', 'hookEventName');
  if (declared) return { event: declared, inner: r };

  // Flattened payload: infer the event from fields only that event carries.
  if (r.modelOutput !== undefined || r.model_output !== undefined) return { event: 'PostInvocation', inner: r };
  if (r.terminationReason !== undefined || r.termination_reason !== undefined) return { event: 'Stop', inner: r };
  if (r.result !== undefined || r.error !== undefined) return { event: 'PostToolUse', inner: r };
  if (r.toolCall !== undefined || r.tool_call !== undefined) return { event: 'PostToolUse', inner: r };
  if (r.invocationNum !== undefined || r.invocation_num !== undefined) return { event: 'PreInvocation', inner: r };

  return { event: undefined, inner: r };
}

/**
 * Internal claude-mem event -> the single Antigravity event it fires on.
 * `observation` is deliberately absent: it is registered on PreToolUse,
 * PostToolUse AND PostInvocation, whose result messages accept different
 * fields, so it can only be resolved from the payload.
 */
const HOST_EVENT_BY_INTERNAL_EVENT: Record<string, string> = {
  'context': 'SessionStart',
  'session-init': 'PreInvocation',
  'summarize': 'Stop',
};

/**
 * SessionStart / PreInvocation results carry `injectSteps`. systemMessage is a
 * USER_HINT for the human's terminal and Antigravity has no channel for one
 * (HookSystemMessage lands in the conversation, not the terminal), so only the
 * real context is injected.
 */
function injectContextSteps(result: HookResult): Record<string, unknown> {
  const additionalContext = result.hookSpecificOutput?.additionalContext?.trim();
  if (!additionalContext) return {};
  return {
    injectSteps: [
      { systemMessage: { systemMessage: stripAnsi(additionalContext) } },
    ],
  };
}

export const antigravityCliAdapter: PlatformAdapter = {

  resolveHostEvent(raw) {
    try {
      return resolveEvent((raw ?? {}) as AnyRecord).event;
    } catch {
      return undefined;
    }
  },

  normalizeInput(raw) {
    captureRawInput(raw);
    const r = (raw ?? {}) as AnyRecord;

    // HookArgsCommon lives under `common` in the nested form and inline in the
    // flattened one; falling back to `r` covers both without branching.
    const common: AnyRecord = (typeof r.common === 'object' && r.common !== null) ? r.common : r;
    const { event, inner } = resolveEvent(r);

    const workspacePaths = pick(common, 'workspacePaths', 'workspace_paths');
    const cwd = pick(r, 'cwd')
      ?? (Array.isArray(workspacePaths) ? workspacePaths[0] : undefined)
      ?? process.env.GEMINI_CWD
      ?? process.env.GEMINI_PROJECT_DIR
      ?? process.env.CLAUDE_PROJECT_DIR
      ?? process.cwd();
    if (!isValidCwd(cwd)) {
      throw new AdapterRejectedInput('invalid_cwd');
    }

    const sessionId = pick(common, 'conversationId', 'conversation_id')
      ?? pick(r, 'session_id')
      ?? pick(common, 'executionId', 'execution_id')
      ?? process.env.GEMINI_SESSION_ID
      ?? undefined;

    const transcriptPath = pick(common, 'transcriptPath', 'transcript_path')
      ?? pick(r, 'transcript_path', 'transcriptPath');
    const transcriptPrompt = transcriptPath
      ? unwrapAgyUserInput(extractLastMessage(transcriptPath, 'user'))
      : '';
    const lastUserInputRaw = pick(common, 'lastUserInput', 'last_user_input');
    const lastUserInputPrompt = typeof lastUserInputRaw === 'string' && lastUserInputRaw.trim()
      ? unwrapAgyUserInput(lastUserInputRaw)
      : '';
    const prompt = pick(r, 'prompt') ?? (lastUserInputPrompt || transcriptPrompt || undefined);

    // HookToolCall is {name, args}; `args` is a google.protobuf.Struct, which
    // protojson renders as a plain JSON object — usable as toolInput as-is.
    const toolCall = pick(inner, 'toolCall', 'tool_call');
    let toolName: string | undefined = (toolCall && toolCall.name) ?? pick(r, 'tool_name', 'toolName');
    let toolInput: unknown = (toolCall && toolCall.args) ?? pick(r, 'tool_input', 'toolInput');
    const mcpCall = unwrapAgyMcpCall(toolName, toolInput);
    if (mcpCall) ({ toolName, toolInput } = mcpCall);
    toolInput = normalizeAgyToolInput(toolName, toolInput, cwd);
    let toolResponse: unknown = pick(r, 'tool_response', 'toolResponse');
    const stepIdx = pick(common, 'stepIdx', 'step_idx') ?? pick(inner, 'stepIdx', 'step_idx') ?? pick(r, 'stepIdx', 'step_idx');
    const toolUseId = toolCall ? agyToolUseId(sessionId, stepIdx) : undefined;

    if (event === 'PostToolUse' || event === 'AfterTool') {
      const toolResult = pick(inner, 'result');
      const rawToolError = pick(inner, 'error');
      const nonEmptyToolError = typeof rawToolError === 'string' && rawToolError.trim()
        ? rawToolError
        : (rawToolError && typeof rawToolError !== 'string' ? rawToolError : undefined);
      if (toolResponse === undefined) {
        if (toolResult !== undefined || nonEmptyToolError !== undefined) {
          toolResponse = {
            ...(toolResult !== undefined ? { result: toolResult } : {}),
            ...(nonEmptyToolError !== undefined ? { is_error: true, error: nonEmptyToolError } : {}),
          };
        } else {
          toolResponse = { status: 'completed' };
        }
      }
    }

    // A model turn is recorded as a synthetic tool call so the observation
    // pipeline sees prompt-in / response-out like it does on every platform.
    const isFlattenedPreInvocation = event === 'PreInvocation'
      && pick(r, 'preInvocationHookArgs', 'pre_invocation_hook_args') === undefined;
    if (event === 'PostInvocation' || event === 'AfterAgent' || isFlattenedPreInvocation) {
      const modelOutput = pick(inner, 'modelOutput', 'model_output')
        ?? pick(r, 'prompt_response', 'promptResponse');
      const modelThinking = pick(inner, 'modelThinking', 'model_thinking');
      if (modelOutput !== undefined) {
        toolName = toolName ?? 'AntigravityProvider';
        toolInput = toolInput ?? { prompt };
        toolResponse = toolResponse ?? {
          response: modelOutput,
          ...(modelThinking !== undefined ? { thinking: modelThinking } : {}),
        };
      } else if (!toolName) {
        const response = antigravityInvocationResponse(transcriptPath);
        if (response) {
          toolName = 'AntigravityProvider';
          toolInput = toolInput ?? { prompt: prompt ?? 'User Query' };
          toolResponse = toolResponse ?? { response };
        }
      }
    }

    if ((event === 'PreToolUse' || event === 'BeforeTool') && toolName && !toolResponse) {
      toolResponse = { _preExecution: true };
    }

    if (event === 'Notification') {
      toolName = toolName ?? 'AntigravityNotification';
      toolInput = toolInput ?? {
        notification_type: pick(r, 'notification_type', 'notificationType'),
        message: pick(r, 'message'),
      };
      toolResponse = toolResponse ?? { details: pick(r, 'details') };
    }

    return {
      sessionId,
      cwd,
      prompt,
      toolName,
      toolInput,
      toolResponse,
      toolUseId,
      transcriptPath,
      model: pick(common, 'modelName', 'model_name'),
      hostEvent: event,
    };
  },

  /**
   * Antigravity validates hook output against the result message for the
   * FIRING event, so the payload is chosen by host event. `hostEvent` comes
   * from the stdin payload; the internal `event` only pins it down for the
   * hooks that map one-to-one, which is why `observation` is absent from
   * HOST_EVENT_BY_INTERNAL_EVENT — it fires on three different host events.
   */
  formatOutput(result: HookResult, event?: string, hostEvent?: string) {
    const host = hostEvent ?? HOST_EVENT_BY_INTERNAL_EVENT[event ?? ''];

    switch (host) {
      case 'SessionStart':
      case 'PreInvocation':
      case 'BeforeAgent':
        return injectContextSteps(result);

      // PreToolHookResult: omitting `decision` is proto3's empty string, which
      // is not 'allow', and Antigravity fails CLOSED — the tool is blocked with
      // an empty reason. Permission is the pre-tool hook's whole purpose, so it
      // must say allow out loud. claude-mem only observes; it never blocks.
      case 'PreToolUse':
      case 'BeforeTool':
        return { decision: 'allow' };

      // PostToolHookResult declares no fields at all — `{}` is the only legal
      // payload. The Post* and Notification hooks all run after the fact, so
      // there is no decision left to make.
      case 'PostToolUse':
      case 'AfterTool':
      case 'PostInvocation':
      case 'AfterAgent':
      case 'Notification':
        return {};

      // StopHookResult: 'stop' allows termination, 'continue'/'block' keep the
      // agent running. Unlike the pre-tool hook this one fails OPEN — an empty
      // decision matches neither blocking value, so the session terminates
      // normally, which is what summarize wants.
      case 'Stop':
      case 'SessionEnd':
      case 'PreCompress':
        return result.decision === 'block' && result.reason
          ? { decision: 'block', reason: stripAnsi(result.reason) }
          : {};

      default:
        // Host event unknown — normalizeInput threw, or the payload had no
        // recognisable event. The two possible mistakes are NOT symmetric: a
        // stray `decision` on a Post* hook is a parse warning logged after the
        // tool already ran, while a bare `{}` on PreToolUse blocks the user's
        // tool outright. So bias toward allow for the hooks that can fire
        // pre-tool, and stay empty for everything else.
        return event === 'observation' ? { decision: 'allow' } : {};
    }
  }
};

// `agy` wraps the real user message in <USER_REQUEST>...</USER_REQUEST> and
// appends injected <ADDITIONAL_METADATA> (local time) and <USER_SETTINGS_CHANGE>
// (model switches) blocks. Keep only the genuine request text.
function unwrapAgyUserInput(text: string): string {
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

function normalizeAgyToolInput(toolName: string | undefined, toolInput: unknown, cwd: string): unknown {
  if (!toolName || !toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) {
    return toolInput;
  }
  const input = toolInput as Record<string, unknown>;
  if (toolName === 'read_file' || toolName === 'view_file' || toolName === 'edit_file' || toolName === 'write_file') {
    const filePath = unwrapArgString(input.file_path ?? input.Path ?? input.path);
    if (filePath && input.file_path !== filePath) {
      return { ...input, file_path: filePath };
    }
    return input;
  }
  if (toolName === 'run_command') {
    const command = unwrapArgString(input.command ?? input.CommandLine);
    if (!command) return input;
    const filePaths = extractFilePaths('Bash', { command }, cwd);
    return {
      ...input,
      command,
      ...(filePaths.length > 0 ? { filePaths } : {}),
    };
  }
  return input;
}

// agy reports every MCP call as one built-in tool, `call_mcp_tool`, with args
// { ServerName, ToolName, Arguments } (captured from agy 1.4.9, #5093). Name it
// the way Claude Code and Codex name MCP tools, mcp__<server>__<tool>, with the
// tool's own arguments, so the work-state, memory-retrieval and save_memory
// handling all see the tool that really ran. Any other shape is kept as sent.
function unwrapAgyMcpCall(toolName: string | undefined, toolInput: unknown): { toolName: string; toolInput: unknown } | null {
  if (toolName !== 'call_mcp_tool' || !toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return null;
  const { ServerName: server, ToolName: tool, Arguments: args } = toolInput as Record<string, unknown>;
  if (typeof server !== 'string' || !server.trim() || typeof tool !== 'string' || !tool.trim()) return null;
  return { toolName: `mcp__${server.trim()}__${tool.trim()}`, toolInput: args ?? {} };
}

// agy sends no tool-call id. Its stepIdx is shared by a step's PreToolUse and
// PostToolUse and keeps counting across the turns of a conversation, so
// conversation + step names one tool call: a replayed hook updates the same
// tool_uses row instead of being skipped for lack of an id.
function agyToolUseId(conversationId: unknown, stepIdx: unknown): string | undefined {
  if (typeof conversationId !== 'string' || !conversationId) return undefined;
  if (typeof stepIdx !== 'number' || !Number.isInteger(stepIdx) || stepIdx < 0) return undefined;
  return `${conversationId}-step-${stepIdx}`;
}

function unwrapArgString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim() || undefined;
    } catch {
      return trimmed.slice(1, -1).trim() || undefined;
    }
  }
  return trimmed;
}

function filePathsReadByToolCalls(toolCalls: unknown, cwd: string, homeDirectory: string): string[] {
  const filePaths: string[] = [];
  const seen = new Set<string>();
  const add = (filePath: string) => {
    if (seen.has(filePath)) return;
    seen.add(filePath);
    filePaths.push(filePath);
  };
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    const callName = typeof call?.name === 'string' ? call.name : '';
    const args = (call?.args && typeof call.args === 'object') ? call.args as Record<string, unknown> : {};
    if (callName === 'read_file' || callName === 'view_file') {
      const filePath = unwrapArgString(args.Path ?? args.file_path ?? args.path);
      if (filePath) add(expandHomeDirectory(filePath, homeDirectory));
    } else if (callName === 'run_command') {
      const command = unwrapArgString(args.CommandLine ?? args.command);
      if (command) extractFilePaths('Bash', { command }, cwd, homeDirectory).forEach(add);
    }
  }
  return filePaths;
}

export interface AntigravityTurnState {
  /** True only when the newest conversational node is the user's USER_INPUT. */
  isNewUserTurn: boolean;
  /** Files read by the tool calls of the newest PLANNER_RESPONSE. */
  filePaths: string[];
}

const NOT_A_NEW_TURN: AntigravityTurnState = { isNewUserTurn: false, filePaths: [] };

export function inspectAntigravityTurn(
  transcriptPath: string | undefined,
  cwd: string,
  homeDirectory: string = homedir(),
): AntigravityTurnState {
  if (!transcriptPath) return NOT_A_NEW_TURN;
  try {
    return findLastJsonlEntryBackward<AntigravityTurnState>(transcriptPath, (node) => {
      if (node?.type === 'USER_INPUT') return { isNewUserTurn: true, filePaths: [] };
      if (node?.type === 'PLANNER_RESPONSE') {
        return { isNewUserTurn: false, filePaths: filePathsReadByToolCalls(node.tool_calls, cwd, homeDirectory) };
      }
      return undefined;
    }) ?? NOT_A_NEW_TURN;
  } catch (error) {
    logger.warn('HOOK', 'antigravity: transcript unreadable, not recording a prompt for this model call', {
      transcriptPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return NOT_A_NEW_TURN;
  }
}

// agy fires PostInvocation after EVERY model call of a turn, including the
// steps that only call tools. What the call said is the text of the newest
// PLANNER_RESPONSE, read only back to the newest USER_INPUT: a tool-only step
// has no text, and an older turn's reply is not this call's, so both give ''
// (#5665).
function antigravityInvocationResponse(transcriptPath: string | undefined): string {
  if (!transcriptPath) return '';
  const text = findLastJsonlEntryBackward<string>(transcriptPath, (node) => {
    if (node?.type === 'USER_INPUT') return '';
    if (node?.type === 'PLANNER_RESPONSE') return contentToText(node.content) ?? '';
    return undefined;
  });
  return text?.trim() ? text : '';
}

// Session-init input for an agy PreInvocation. A new user turn keeps the
// prompt (as `submittedPrompt`); a follow-up call gets `submittedPrompt: null`,
// session-init's "not a user turn", plus the files its tool step read.
export function resolveAntigravityPreInvocation(
  input: NormalizedHookInput,
  homeDirectory: string = homedir(),
): NormalizedHookInput {
  const { isNewUserTurn, filePaths } = inspectAntigravityTurn(input.transcriptPath, input.cwd, homeDirectory);
  if (isNewUserTurn) {
    return input.prompt === undefined ? input : { ...input, submittedPrompt: input.prompt };
  }
  return {
    ...input,
    submittedPrompt: null,
    toolInput: { prompt: input.prompt ?? 'User Query', filePaths },
  };
}
