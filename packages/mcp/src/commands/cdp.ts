import { isPageClosedError, StepError } from "./output.js";
import { pushBounded, type TabState } from "./tab-state.js";

const CDP_NAME_RE = /^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/;

function requireCdpSession(state: TabState) {
  const session = state.cdp.session;
  if (!session) {
    throw new StepError("No CDP session available for the current tab.");
  }
  return session;
}

function validateCdpName(name: string, kind: "method" | "event"): void {
  if (!CDP_NAME_RE.test(name)) {
    throw new StepError(`Invalid CDP ${kind} "${name}". Expected <Domain>.<name>.`);
  }
}

export async function sendCdp(
  state: TabState,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  validateCdpName(method, "method");
  const session = requireCdpSession(state);
  const result = await session.send(method as never, params as never);

  const [domain, action] = method.split(".");
  if (domain && action === "enable") {
    state.cdp.enabledDomains.add(domain);
  } else if (domain && action === "disable") {
    state.cdp.enabledDomains.delete(domain);
  }

  return result;
}

export function subscribe(state: TabState, event: string): void {
  validateCdpName(event, "event");
  const session = requireCdpSession(state);
  if (state.cdp.subscribedEvents.has(event)) {
    return;
  }

  const handler = (params: unknown) => {
    pushBounded(state.cdp.events, {
      event,
      params,
      timestamp: Date.now(),
    });

    const remaining = [];
    for (const waiter of state.cdp.waiters) {
      if (waiter.event === event) {
        waiter.resolve(params);
      } else {
        remaining.push(waiter);
      }
    }
    state.cdp.waiters = remaining;
  };

  session.on(event as never, handler as never);
  state.cdp.subscribedEvents.add(event);
  state.cdp.listeners.set(event, handler);
}

export async function waitForCdpEvent(
  state: TabState,
  event: string,
  timeoutMs: number,
): Promise<unknown> {
  validateCdpName(event, "event");
  const session = requireCdpSession(state);

  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let tempHandler: ((params: unknown) => void) | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (tempHandler) {
        if (typeof session.off === "function") {
          session.off(event as never, tempHandler as never);
        } else if (typeof session.removeListener === "function") {
          session.removeListener(event as never, tempHandler as never);
        }
        tempHandler = undefined;
      }
      state.cdp.waiters = state.cdp.waiters.filter((w) => w !== waiter);
    };

    const waiter = {
      event,
      resolve: (params: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(params);
      },
      reject: (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      },
    };

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new StepError(`Timed out waiting for CDP event "${event}" after ${timeoutMs} ms.`));
    }, timeoutMs);

    state.cdp.waiters.push(waiter);
    if (!state.cdp.subscribedEvents.has(event)) {
      tempHandler = (params: unknown) => {
        waiter.resolve(params);
      };
      session.on(event as never, tempHandler as never);
    }
  });
}

export async function releaseAgentCdp(state: TabState): Promise<void> {
  const session = state.cdp.session;

  for (const waiter of [...state.cdp.waiters]) {
    waiter.reject(new StepError("CDP session released."));
  }
  state.cdp.waiters = [];

  if (session) {
    for (const [event, handler] of state.cdp.listeners) {
      if (typeof session.off === "function") {
        session.off(event as never, handler as never);
      } else if (typeof session.removeListener === "function") {
        session.removeListener(event as never, handler as never);
      }
    }
    state.cdp.listeners.clear();
    state.cdp.subscribedEvents.clear();

    const domains = [...state.cdp.enabledDomains];
    state.cdp.enabledDomains.clear();
    for (const domain of domains) {
      await session.send(`${domain}.disable` as never).catch((err) => {
        if (isPageClosedError(err)) {
          return;
        }
      });
    }
  } else {
    state.cdp.listeners.clear();
    state.cdp.subscribedEvents.clear();
    state.cdp.enabledDomains.clear();
  }
}
