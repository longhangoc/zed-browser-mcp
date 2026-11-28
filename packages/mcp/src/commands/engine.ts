import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BrowserBackend, Capability, SessionIO, TabContext } from "../contracts.js";
import {
  availableCommands,
  COMMANDS_BY_NAME,
  releaseAgentCdp,
  type CommandContext,
  type CommandDef,
  type CommandResult,
  type TabSessionContext,
} from "./commands.js";
import { hiddenTabs } from "./hidden-tabs.js";
import {
  cap,
  errorMessage,
  isTabUnavailableError,
  MAX_IMAGES,
  RESPONSE_CAP,
  StepError,
} from "./output.js";
import {
  parseArgs,
  parseCommands,
  type CommandLine,
  type ParsedArgs,
} from "./parser.js";
import {
  bindTabPage,
  createTabState,
  type ActiveDialog,
  type TabState,
} from "./tab-state.js";

interface PreparedStep {
  line: CommandLine;
  def: CommandDef;
  parsed: ParsedArgs;
  echo: string;
}

interface ImageBlock {
  type: "image";
  data: string;
  mimeType: "image/jpeg";
}

function buildContent(
  outputLines: string[],
  images: ImageBlock[],
): CallToolResult["content"] {
  const lines = [...outputLines];
  let cappedImages = images;
  if (images.length > MAX_IMAGES) {
    cappedImages = images.slice(0, MAX_IMAGES);
    lines.push(
      `[Note: ${images.length - MAX_IMAGES} additional image(s) omitted; max ${MAX_IMAGES} images per response.]`,
    );
  }

  const text = cap(lines.join("\n"), RESPONSE_CAP, "response truncated at 80000 chars");
  return [{ type: "text", text }, ...cappedImages];
}

export class CommandEngine {
  private readonly tabStates = new Map<number, TabState>();
  private readonly sessionTabs = new Map<string, number>();
  private readonly unsubscribeDisconnect: () => void;

  constructor(private readonly backend: BrowserBackend) {
    this.unsubscribeDisconnect = this.backend.onBrowserDisconnect(() => {
      void this.reconcileTabs();
    });
  }

  private async reconcileTabs(): Promise<void> {
    try {
      const openTabs = await this.backend.listTabs();
      const openIds = new Set(openTabs.map((t) => t.id));
      const trackedIds = new Set<number>([
        ...this.tabStates.keys(),
        ...this.sessionTabs.values(),
      ]);
      for (const tabId of trackedIds) {
        if (!openIds.has(tabId)) {
          await this.releaseTab(tabId);
        }
      }
    } catch {
      // Ignore reconciliation failures during disconnect.
    }
  }

  private async releaseTab(tabId: number): Promise<void> {
    const state = this.tabStates.get(tabId);
    if (state) {
      this.tabStates.delete(tabId);
      await releaseAgentCdp(state).catch(() => {});
    }
    hiddenTabs.untrack(tabId);
    for (const [sessId, activeId] of this.sessionTabs) {
      if (activeId === tabId) {
        this.sessionTabs.delete(sessId);
      }
    }
    await this.backend.release(tabId).catch(() => {});
  }

  async dispose(): Promise<void> {
    this.unsubscribeDisconnect();
    for (const tabId of [...this.tabStates.keys()]) {
      await this.releaseTab(tabId);
    }
    this.sessionTabs.clear();
  }

  private async getTabContext(
    sessionId: string,
    requestedTabId?: number,
  ): Promise<TabSessionContext> {
    const cachedTabId =
      requestedTabId === undefined ? this.sessionTabs.get(sessionId) : undefined;
    let tabId = requestedTabId ?? cachedTabId ?? (await this.backend.currentTabId());

    if (tabId === undefined) {
      throw new StepError(
        "No active browser tab. Open one with `tab new` or list tabs with `tab list`.",
      );
    }

    let tabCtx: TabContext;
    try {
      tabCtx = await this.backend.tab(tabId);
    } catch (err) {
      if (!isTabUnavailableError(err)) {
        throw err;
      }

      await this.releaseTab(tabId);

      if (requestedTabId !== undefined || cachedTabId === undefined) {
        throw err;
      }

      const fallbackTabId = await this.backend.currentTabId();
      if (fallbackTabId === undefined) {
        throw new StepError(
          "No active browser tab. Open one with `tab new` or list tabs with `tab list`.",
        );
      }
      if (fallbackTabId === tabId) {
        throw err;
      }

      tabId = fallbackTabId;
      try {
        tabCtx = await this.backend.tab(tabId);
      } catch (retryErr) {
        if (isTabUnavailableError(retryErr)) {
          await this.releaseTab(tabId);
        }
        throw retryErr;
      }
    }

    hiddenTabs.track(tabId, tabCtx.cdp, tabCtx.page);

    let state = this.tabStates.get(tabId);
    if (!state) {
      state = createTabState(tabId);
      this.tabStates.set(tabId, state);
    }

    bindTabPage(state, tabCtx.page, tabCtx.cdp, () => {
      void this.releaseTab(tabId);
    });
    this.sessionTabs.set(sessionId, tabId);

    return {
      tabId,
      page: tabCtx.page,
      cdp: tabCtx.cdp,
      state,
    };
  }

  async execute(
    sessionId: string,
    io: SessionIO,
    capabilities: readonly Capability[],
    commandsInput: string | string[],
  ): Promise<CallToolResult> {
    let lines: CommandLine[];
    try {
      lines = parseCommands(commandsInput);
    } catch (err) {
      return {
        content: [{ type: "text", text: errorMessage(err) }],
        isError: true,
      };
    }

    if (lines.length === 0) {
      return {
        content: [{ type: "text", text: "No commands to execute." }],
        isError: false,
      };
    }

    const capSet = new Set<Capability>(capabilities);
    const prepared: PreparedStep[] = [];

    try {
      for (const line of lines) {
        const first = line.tokens[0]!;
        if (first.quoted) {
          throw new StepError(`Line ${line.line}: Command name cannot be quoted.`);
        }
        const name = first.text.toLowerCase();
        const def = COMMANDS_BY_NAME.get(name);
        if (!def) {
          throw new StepError(
            `Line ${line.line}: Unknown command "${name}". Run "help" to list commands.`,
          );
        }
        if (def.capability && !capSet.has(def.capability)) {
          throw new StepError(
            `Line ${line.line}: Command "${name}" requires capability "${def.capability}" (--caps ${def.capability}).`,
          );
        }

        const parsed = parseArgs(name, line.tokens.slice(1), def.flags);
        def.validate?.(parsed);
        const echo = def.formatEcho ? def.formatEcho(line, parsed) : line.source;
        prepared.push({ line, def, parsed, echo });
      }
    } catch (err) {
      return {
        content: [{ type: "text", text: errorMessage(err) }],
        isError: true,
      };
    }

    const needsBrowser = prepared.some((s) => s.def.name !== "help");
    if (needsBrowser) {
      const reason = this.backend.unavailableReason();
      if (reason) {
        return {
          content: [{ type: "text", text: reason }],
          isError: true,
        };
      }
    }

    const outputLines: string[] = [];
    const images: ImageBlock[] = [];

    for (const stepItem of prepared) {
      const { line, def, parsed, echo } = stepItem;
      let tabCtx: TabSessionContext | undefined;

      try {
        if (def.requiresTab) {
          tabCtx = await this.getTabContext(sessionId);
          if (tabCtx.state.dialog && def.name !== "dialog") {
            outputLines.push(
              `Step ${line.step} (${echo}) blocked: a ${tabCtx.state.dialog.type} dialog is open (${JSON.stringify(tabCtx.state.dialog.message)}). Run \`dialog accept\` or \`dialog dismiss\` first.`,
            );
            return {
              content: buildContent(outputLines, images),
              isError: true,
            };
          }
        }

        const ctx: CommandContext = {
          backend: this.backend,
          io,
          capabilities,
          step: line,
          parsed,
          tabId: tabCtx?.tabId ?? this.sessionTabs.get(sessionId),
          page: tabCtx?.page,
          cdp: tabCtx?.cdp,
          state: tabCtx?.state,
          setCurrentTabId: (newTabId) => {
            if (newTabId === undefined) {
              this.sessionTabs.delete(sessionId);
            } else {
              this.sessionTabs.set(sessionId, newTabId);
            }
          },
          getTabContext: (requestedId) => this.getTabContext(sessionId, requestedId),
          releaseTab: (id) => this.releaseTab(id),
        };

        let result: CommandResult;
        if (def.requiresTab && tabCtx) {
          const state = tabCtx.state;
          const stepPromise = def.run(ctx);
          let dialogWaiter: ((active: ActiveDialog) => void) | undefined;
          const dialogPromise = new Promise<{ kind: "dialog"; active: ActiveDialog }>((resolve) => {
            dialogWaiter = (active) => resolve({ kind: "dialog", active });
            state.dialogWaiters.add(dialogWaiter);
          });

          const raceOutcome = await Promise.race([
            stepPromise.then((res) => ({ kind: "done" as const, res })),
            dialogPromise,
          ]);
          if (dialogWaiter) {
            state.dialogWaiters.delete(dialogWaiter);
          }

          if (raceOutcome.kind === "dialog") {
            // Prevent unhandled rejection while waiting for follow-up `dialog` command
            stepPromise.catch(() => {});
            raceOutcome.active.pendingStep = stepPromise;
            const defaultPart = raceOutcome.active.defaultValue
              ? ` (default: ${JSON.stringify(raceOutcome.active.defaultValue)})`
              : "";
            outputLines.push(
              `⏸ Step ${line.step} (${echo}) paused by ${raceOutcome.active.type} dialog: ${JSON.stringify(raceOutcome.active.message)}${defaultPart}. Run \`dialog accept\` or \`dialog dismiss\` to continue.`,
            );
            return {
              content: buildContent(outputLines, images),
              isError: false,
            };
          }
          result = raceOutcome.res;
        } else {
          result = await def.run(ctx);
        }

        outputLines.push(`✓ ${echo}`);
        if (result.output !== undefined && result.output.length > 0) {
          outputLines.push(result.output);
        }
        if (result.image) {
          images.push({
            type: "image",
            data: result.image.data,
            mimeType: result.image.mimeType,
          });
        }
      } catch (err) {
        if (tabCtx && isTabUnavailableError(err)) {
          await this.releaseTab(tabCtx.tabId);
        }
        outputLines.push(`Step ${line.step} (${echo}) failed: ${errorMessage(err)}`);
        return {
          content: buildContent(outputLines, images),
          isError: true,
        };
      }
    }

    return {
      content: buildContent(outputLines, images),
      isError: false,
    };
  }
}

export { availableCommands };
