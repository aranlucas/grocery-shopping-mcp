import { Effect } from "effect";

/** A port's Effect-returning methods as Promises, the way tests write fakes and read state. */
export type PromisePort<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Effect.Effect<infer R, infer _E, infer _Env>
    ? (...args: A) => Promise<R>
    : T[K] extends (...args: never[]) => unknown
      ? T[K]
      : T[K] extends object
        ? PromisePort<T[K]>
        : T[K];
};

/** A port member; the adapter forwards its arguments untouched and only wraps its result. */
type Member = (...args: never[]) => unknown;

function isMember(value: unknown): value is Member {
  return typeof value === "function";
}

function isNested(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/**
 * View `port` with every method call passed through `adaptCall`. Members are
 * read on each access, so a spy installed after adaptation still applies, and
 * nested stores are adapted the same way.
 */
function adapt<P extends object, R>(port: P, adaptCall: (call: () => unknown) => R): P {
  return new Proxy(port, {
    get(target, key) {
      // SAFETY: the trap reads only the key it was probed with; an absent member reads as undefined.
      const value: unknown = target[key as keyof P];

      if (isMember(value)) {
        return (...args: never[]) => adaptCall(() => value.apply(target, args));
      }

      return isNested(value) ? adapt(value, adaptCall) : value;
    },
  });
}

/**
 * Serve a Promise fake through an Effect port. Each call runs when its Effect
 * runs, and a rejection or synchronous throw becomes the Effect's failure.
 */
export function fromPromises<T extends object>(fake: PromisePort<T>): T {
  const port = adapt(fake, (call) =>
    Effect.tryPromise({ try: async () => call(), catch: (cause) => cause }),
  );

  // SAFETY: `adapt` keeps every member of `PromisePort<T>` and turns each Promise result into the matching Effect of `T`.
  return port as T;
}

/** Call an Effect port with Promises; a failure rejects with the failure value. */
export function toPromises<T extends object>(port: T): PromisePort<T> {
  const promised = adapt(port, (call) => {
    const result = call();

    // SAFETY: a port's Effects need no services; tests provide fully wired ports.
    return Effect.isEffect(result)
      ? Effect.runPromise(result as Effect.Effect<unknown, unknown>)
      : Promise.resolve(result);
  });

  // SAFETY: `adapt` keeps every member of `T` and runs each Effect result to the matching Promise of `PromisePort<T>`.
  return promised as PromisePort<T>;
}
