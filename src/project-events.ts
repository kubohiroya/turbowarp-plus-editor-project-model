import type {MessageProject} from './project-messages.ts';
import {walkScripts} from './project-scripts.ts';

type Result<T> = {readonly ok: true; readonly value: T} | {readonly ok: false; readonly code: string};
const success = <T>(value: T) => ({ok: true as const, value});
const unavailable = Object.freeze({ok: false, code: 'UNAVAILABLE'} as const);
type Listen = (listener: () => void) => () => void;
type Ref = {readonly symbolId: string};

/** Pass the combined eventBlockMetadata() tables from Events and Clones, with the saved opcodes. */
export interface EventBlockMetadata {
    operation: 'send' | 'sendAndWait' | 'whenReceived' | 'subscribe' | 'sendTo' | 'sendToKey' | 'whenAddressed';
    opcode: string;
    eventField: string;
    location: 'input' | 'field';
    waitsForCompletion: boolean;
    targeted?: boolean;
}

export type EventSite = Readonly<{
    owner: Readonly<{id: string; name: string; isStage: boolean}>;
    blockId: string;
    scriptId: string;
    kind: 'event' | 'targeted';
    operation: EventBlockMetadata['operation'];
    wait: boolean;
}>;
export type UnknownEventSite = EventSite & {readonly reason: 'dynamic' | 'unresolved'};

type Receiver = {readonly ownerId: string; readonly receiverId: string; readonly kind: string};
type Source = {readonly ownerId: string; readonly sourceId: string};
interface LiveEvents {
    subscriptions(event: Ref): Result<readonly Receiver[]>;
    receivers(event: Ref): Result<readonly Receiver[]>;
    sources(event: Ref): Result<readonly Source[]>;
}

export interface EventGraphHost {
    /** Omit the project when the exported player discarded the scripts. */
    project?: MessageProject;
    metadata: readonly EventBlockMetadata[];
    callerTargetId: string;
    symbols?: {
        resolveFor(value: unknown, request: {callerTargetId: string; use: 'event'}): Result<{id: string}>;
        onChange?: Listen;
    };
    /** Get a fresh target port after stop or restart. Never retain a VM thread or a subscription handle. */
    live?: () => Partial<LiveEvents> | undefined;
    onProjectChange?: Listen;
    onEventsChange?: Listen;
}

type Sites = {senders: EventSite[]; receivers: EventSite[]; registrations: EventSite[]};
const empty = (): Sites => ({senders: [], receivers: [], registrations: []});

function scan(project: MessageProject, metadata: readonly EventBlockMetadata[],
    symbols: NonNullable<EventGraphHost['symbols']>) {
    const operations = new Map(metadata.map(info => [info.opcode, info]));
    const byId = new Map<string, Sites>();
    const unknown: UnknownEventSite[] = [];
    for (const target of project.targets) {
        if (!target.isOriginal) continue;
        if (!target.blocks?.getScripts || !target.blocks.getBlock) return;
        const owner = Object.freeze({id: target.id, name: target.getName(), isStage: target.isStage});
        for (const {root, block} of walkScripts(target.blocks)) {
            const info = operations.get(block.opcode);
            if (!info) continue;
            const {operation, eventField} = info;
            const site: EventSite = Object.freeze({
                owner, blockId: block.id, scriptId: root.id, operation,
                kind: info.targeted ? 'targeted' : 'event', wait: info.waitsForCompletion
            });
            let value = block.fields?.[eventField]?.value;
            if (info.location === 'input') {
                const input = block.inputs?.[eventField];
                const current = input?.block ? target.blocks.getBlock(input.block) : undefined;
                if (current && !current.shadow && current.id !== input?.shadow) {
                    unknown.push(Object.freeze({...site, reason: 'dynamic'}));
                    continue;
                }
                // The active menu is the only source. Never read KEY or a hidden shadow behind a reporter.
                value = current?.fields?.events?.value ?? current?.fields?.TEXT?.value;
            }
            const resolved = value == null ? undefined : symbols.resolveFor(value, {callerTargetId: target.id, use: 'event'});
            if (!resolved?.ok) {
                unknown.push(Object.freeze({...site, reason: 'unresolved'}));
                continue;
            }
            const {id} = resolved.value;
            const sites = byId.get(id) ?? empty();
            byId.set(id, sites);
            if (operation === 'subscribe') sites.registrations.push(site);
            else if (info.location === 'field') sites.receivers.push(site);
            else sites.senders.push(site);
        }
    }
    return {byId, unknown: Object.freeze(unknown)};
}

export interface EventGraph {
    senders(event: Ref): Result<readonly EventSite[]>;
    receivers(event: Ref): Result<readonly EventSite[]>;
    registrations(event: Ref): Result<readonly EventSite[]>;
    unresolved(): Result<readonly UnknownEventSite[]>;
    subscriptions(event: Ref): Result<readonly Readonly<{ownerId: string; registrationId: string}>[]>;
    liveReceivers(event: Ref): Result<readonly Receiver[]>;
    sources(event: Ref): Result<readonly Source[]>;
    onChange: Listen;
    invalidate(): void;
    dispose(): void;
}

/** One graph per project and caller. Static sites are cached independently of live target registrations. */
export function createEventGraph(host: EventGraphHost): EventGraph {
    let index: ReturnType<typeof scan> | undefined;
    let disposed = false;
    const listeners = new Set<() => void>();
    const notify = () => { for (const listener of listeners) listener(); };
    const invalidate = () => {
        index = undefined;
        notify();
    };
    const off = [host.onProjectChange?.(invalidate), host.symbols?.onChange?.(invalidate), host.onEventsChange?.(notify)];
    const current = () => {
        if (disposed || !host.project || !host.symbols || !host.metadata.length) return;
        return index ??= scan(host.project, host.metadata, host.symbols);
    };
    function sites(event: Ref, category: keyof Sites): Result<readonly EventSite[]> {
        if (disposed || !host.symbols) return unavailable;
        const result = host.symbols.resolveFor({$symbol: event.symbolId}, {callerTargetId: host.callerTargetId, use: 'event'});
        if (!result.ok) return result;
        const snapshot = current();
        if (!snapshot) return unavailable;
        return success(Object.freeze(snapshot.byId.get(result.value.id)?.[category] ?? []));
    }
    const live = () => disposed ? undefined : host.live?.();
    return {
        senders: (event: Ref) => sites(event, 'senders'),
        receivers: (event: Ref) => sites(event, 'receivers'),
        registrations: (event: Ref) => sites(event, 'registrations'),
        unresolved(): Result<readonly UnknownEventSite[]> {
            const snapshot = current();
            return snapshot ? success(snapshot.unknown) : unavailable;
        },
        subscriptions(event: Ref) {
            const result = live()?.subscriptions?.(event);
            if (!result?.ok) return result ?? unavailable;
            return success(Object.freeze(result.value.map(({ownerId, receiverId}) =>
                Object.freeze({ownerId, registrationId: receiverId}))));
        },
        liveReceivers: (event: Ref) => live()?.receivers?.(event) ?? unavailable,
        sources: (event: Ref) => live()?.sources?.(event) ?? unavailable,
        onChange(listener: () => void) {
            if (!disposed) listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        invalidate,
        dispose() {
            if (disposed) return;
            disposed = true;
            index = undefined;
            listeners.clear();
            for (const remove of off.splice(0)) remove?.();
        }
    };
}
