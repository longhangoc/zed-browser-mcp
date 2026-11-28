import type { CDPSession, ConsoleMessage, Dialog, Page, Request, Response } from "playwright-core";

export const MAX_BUFFER_SIZE = 500;

export interface ConsoleEntry {
  kind: "console";
  type: string;
  text: string;
  location?: string;
  timestamp: number;
}

export interface UncaughtEntry {
  kind: "uncaught";
  message: string;
  stack?: string;
  timestamp: number;
}

export interface RequestEntry {
  id: number;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  failed?: boolean;
  failureText?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  body?: string;
  getBody?: () => Promise<string | undefined>;
  timestamp: number;
}

export interface ActiveDialog {
  dialog: Dialog;
  type: string;
  message: string;
  defaultValue: string;
  pendingStep?: Promise<unknown>;
}

export interface CdpEventEntry {
  event: string;
  params: unknown;
  timestamp: number;
}

export interface CdpEventWaiter {
  event: string;
  resolve: (params: unknown) => void;
  reject: (err: Error) => void;
}

export interface AgentCdpState {
  session?: CDPSession;
  subscribedEvents: Set<string>;
  events: CdpEventEntry[];
  enabledDomains: Set<string>;
  listeners: Map<string, (params: unknown) => void>;
  waiters: CdpEventWaiter[];
}

export interface TabState {
  tabId: number;
  page?: Page;
  console: ConsoleEntry[];
  uncaught: UncaughtEntry[];
  requests: RequestEntry[];
  nextRequestId: number;
  dialog?: ActiveDialog;
  dialogWaiters: Set<(dialog: ActiveDialog) => void>;
  cdp: AgentCdpState;
}

export function pushBounded<T>(buffer: T[], item: T, max = MAX_BUFFER_SIZE): void {
  buffer.push(item);
  if (buffer.length > max) {
    buffer.splice(0, buffer.length - max);
  }
}

export function createTabState(tabId: number): TabState {
  return {
    tabId,
    console: [],
    uncaught: [],
    requests: [],
    nextRequestId: 1,
    dialogWaiters: new Set(),
    cdp: {
      subscribedEvents: new Set(),
      events: [],
      enabledDomains: new Set(),
      listeners: new Map(),
      waiters: [],
    },
  };
}

const boundPages = new WeakSet<Page>();

export function bindTabPage(
  state: TabState,
  page: Page,
  cdpSession?: CDPSession,
  onClose?: () => void,
): void {
  if (cdpSession) {
    state.cdp.session = cdpSession;
  }

  state.page = page;
  if (typeof page.on !== "function" || boundPages.has(page)) {
    return;
  }
  boundPages.add(page);

  const requestMap = new WeakMap<object, RequestEntry>();

  page.on("console", (msg: ConsoleMessage) => {
    const loc = typeof msg.location === "function" ? msg.location() : undefined;
    const location = loc?.url
      ? loc.lineNumber !== undefined
        ? `${loc.url}:${loc.lineNumber}`
        : loc.url
      : undefined;
    pushBounded(state.console, {
      kind: "console",
      type: typeof msg.type === "function" ? msg.type() : "log",
      text: typeof msg.text === "function" ? msg.text() : String(msg),
      ...(location ? { location } : {}),
      timestamp: Date.now(),
    });
  });

  page.on("pageerror", (err: Error) => {
    pushBounded(state.uncaught, {
      kind: "uncaught",
      message: err instanceof Error ? err.message : String(err),
      ...(err instanceof Error && err.stack ? { stack: err.stack } : {}),
      timestamp: Date.now(),
    });
  });

  page.on("request", (req: Request) => {
    const entry: RequestEntry = {
      id: state.nextRequestId++,
      method: typeof req.method === "function" ? req.method() : "GET",
      url: typeof req.url === "function" ? req.url() : "",
      resourceType: typeof req.resourceType === "function" ? req.resourceType() : "other",
      requestHeaders: typeof req.headers === "function" ? req.headers() : undefined,
      postData:
        typeof req.postData === "function" ? (req.postData() ?? undefined) : undefined,
      timestamp: Date.now(),
    };
    requestMap.set(req, entry);
    pushBounded(state.requests, entry);
  });

  page.on("response", (res: Response) => {
    const req = typeof res.request === "function" ? res.request() : undefined;
    const existing = req ? requestMap.get(req) : undefined;
    const status = typeof res.status === "function" ? res.status() : undefined;
    const statusText = typeof res.statusText === "function" ? res.statusText() : undefined;
    const responseHeaders = typeof res.headers === "function" ? res.headers() : undefined;
    const getBody =
      typeof res.text === "function"
        ? async () => {
            if (existing?.body !== undefined) {
              return existing.body;
            }
            const text = await res.text();
            if (existing) {
              existing.body = text;
            }
            return text;
          }
        : undefined;

    if (existing) {
      existing.status = status;
      existing.statusText = statusText;
      existing.responseHeaders = responseHeaders;
      existing.getBody = getBody;
    } else if (req) {
      const entry: RequestEntry = {
        id: state.nextRequestId++,
        method: typeof req.method === "function" ? req.method() : "GET",
        url: typeof req.url === "function" ? req.url() : "",
        resourceType: typeof req.resourceType === "function" ? req.resourceType() : "other",
        status,
        statusText,
        responseHeaders,
        getBody,
        timestamp: Date.now(),
      };
      requestMap.set(req, entry);
      pushBounded(state.requests, entry);
    }
  });

  page.on("requestfailed", (req: Request) => {
    const existing = requestMap.get(req);
    const failureText =
      typeof req.failure === "function" ? req.failure()?.errorText : undefined;
    if (existing) {
      existing.failed = true;
      existing.failureText = failureText;
    }
  });

  page.on("dialog", (dialog: Dialog) => {
    const active: ActiveDialog = {
      dialog,
      type: typeof dialog.type === "function" ? dialog.type() : "alert",
      message: typeof dialog.message === "function" ? dialog.message() : "",
      defaultValue: typeof dialog.defaultValue === "function" ? dialog.defaultValue() : "",
    };
    state.dialog = active;
    for (const waiter of state.dialogWaiters) {
      waiter(active);
    }
    state.dialogWaiters.clear();
  });

  page.on("close", () => {
    state.dialog = undefined;
    state.dialogWaiters.clear();
    onClose?.();
  });
}
