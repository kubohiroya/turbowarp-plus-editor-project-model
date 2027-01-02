import type {EventQueries} from './message-blocks.ts';
import type {MessageProject, MessageTarget} from './project-messages.ts';
import {createEventGraph, type EventBlockMetadata, type EventGraphHost} from './project-events.ts';

type Symbols = NonNullable<EventGraphHost['symbols']> & {
    menuItems?(targetId: string, use: 'event'): {text: string; value: string}[];
};
interface QueryHost {
    project: MessageProject;
    editingTarget(): MessageTarget | null | undefined;
    metadata: readonly EventBlockMetadata[];
    symbols(): Symbols | undefined;
    live(target: MessageTarget): ReturnType<NonNullable<EventGraphHost['live']>>;
    onProjectChange: NonNullable<EventGraphHost['onProjectChange']>;
}

/** The menu belongs to the editing target. Execution always uses the caller, including a clone. */
export function createCallerQueries(host: QueryHost) {
    const views = new Map<MessageTarget, EventQueries>();
    let symbols: Symbols | undefined, detach: (() => void) | undefined;
    let disposed = false;
    const clear = () => {
        for (const view of views.values()) view.graph.dispose();
        views.clear();
    };
    const off = host.onProjectChange(clear);
    const forTarget = (caller = host.editingTarget()) => {
        if (disposed || !caller || !host.project.targets.includes(caller)) return;
        const port = host.symbols();
        if (symbols !== port) {
            clear();
            detach?.();
            symbols = port;
            detach = port?.onChange?.(clear);
        }
        if (!port?.resolveFor) return;
        const cached = views.get(caller);
        if (cached) return cached;
        const current = () => !disposed && views.get(caller) === view &&
            host.symbols() === port && host.project.targets.includes(caller);
        const resolve = (value: unknown) => {
            if (!current()) return;
            const ref = port.resolveFor(value, {callerTargetId: caller.id, use: 'event'});
            if (ref.ok) return {symbolId: ref.value.id};
        };
        const view: EventQueries = {
            resolve,
            menu: () => current() ? (port.menuItems?.(caller.id, 'event') ?? []).filter(item => resolve(item.value)) : [],
            graph: createEventGraph({
                project: host.project, metadata: host.metadata, callerTargetId: caller.id,
                symbols: {resolveFor: (value, request) => current() ? port.resolveFor(value, request) :
                    {ok: false, code: 'UNAVAILABLE'}},
                // Events discards target ports on stop, even when the target object survives.
                live: () => current() ? host.live(caller) : undefined
            })
        };
        views.set(caller, view);
        return view;
    };
    return {
        forTarget,
        dispose() {
            if (disposed) return;
            disposed = true;
            clear();
            detach?.();
            off();
        }
    };
}
