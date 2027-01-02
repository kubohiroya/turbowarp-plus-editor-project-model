import {projectMessageGraph, scanMessageSites, type MessageDirection, type MessageGraph,
    type MessageGraphNode, type MessageProject, type ProjectMessage, type UnknownSend} from './project-messages.ts';

type Query = {key: string} | {name: string};
type ErrorCode = 'NOT_FOUND' | 'NO_TARGET' | 'AMBIGUOUS' | 'UNAVAILABLE';
type Result<T> = {ok: true; value: T} | {ok: false; code: ErrorCode};
const success = <T>(value: T) => ({ok: true as const, value});
const fail = (code: ErrorCode) => ({ok: false as const, code});
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const byOwner = (a: MessageGraphNode, b: MessageGraphNode) =>
    Number(b.isStage) - Number(a.isStage) || compare(a.name, b.name) || compare(a.id, b.id);

export type QueryGraph = MessageGraph & {version: 1; unknownSends: readonly UnknownSend[]};

function snapshot(project: MessageProject) {
    if (!project.targets.some(t => t.isStage && t.isOriginal) ||
        project.targets.some(t => t.isOriginal && (!t.blocks?.getScripts || !t.blocks.getBlock))) return;
    const {messages, unknownSends} = scanMessageSites(project);
    messages.sort((a, b) => compare(a.name, b.name) || compare(a.key, b.key));
    const graph = projectMessageGraph(project, messages);
    const targets = [...graph.targets].sort(byOwner);
    const rank = new Map(targets.map((target, i) => [target.id, i]));
    const edges = [...graph.edges].sort((a, b) => rank.get(a.targetId)! - rank.get(b.targetId)! ||
        compare(a.messageKey, b.messageKey) || compare(a.direction, b.direction));
    unknownSends.sort((a, b) => byOwner(a.owner, b.owner) || compare(a.blockId, b.blockId));
    const byKey = new Map<string, ProjectMessage>();
    const byName = new Map<string, ProjectMessage | null>();
    const owners = new Map(targets.map(t => [t.id, {send: new Set<string>(), receive: new Set<string>()}]));
    for (const message of messages) {
        byKey.set(message.key, message);
        byName.set(message.name, byName.has(message.name) ? null : message);
        for (const uses of [message.sends, message.receives]) {
            for (const use of uses) {
                owners.get(use.targetId)![use.direction].add(message.key);
                Object.freeze(use);
            }
            Object.freeze(uses);
        }
        Object.freeze(message);
    }
    for (const site of unknownSends) Object.freeze(site.owner);
    const freeze = <T>(items: readonly T[]) => Object.freeze(items.map(item => Object.freeze(item)));
    const view: QueryGraph = Object.freeze({version: 1, targets: freeze(targets), messages: freeze(graph.messages),
        edges: freeze(edges), unknownSends: freeze(unknownSends)});
    return {messages: Object.freeze(messages), byKey, byName, owners, graph: view};
}

/** Read-only, scoped to one project. A host without edit notifications can invalidate explicitly. */
export function createMessageIndex(project: MessageProject, onChange?: (invalidate: () => void) => () => void) {
    let cached: ReturnType<typeof snapshot>;
    let disposed = false;
    const invalidate = () => { cached = undefined; };
    const off = onChange?.(invalidate);
    const current = () => disposed ? undefined : cached ??= snapshot(project);
    return {
        invalidate,
        dispose() {
            if (disposed) return;
            disposed = true;
            invalidate();
            off?.();
        },
        all: () => current()?.messages ?? [],
        graph: () => current()?.graph,
        unknownSends: () => current()?.graph.unknownSends ?? [],
        lookup(query: Query): Result<ProjectMessage> {
            const index = current();
            if (!index) return fail('UNAVAILABLE');
            const item = 'key' in query ? index.byKey.get(query.key) : index.byName.get(query.name);
            if (item === null) return fail('AMBIGUOUS');
            return item ? success(item) : fail('NOT_FOUND');
        },
        forTarget(id: string, direction: MessageDirection): Result<readonly string[]> {
            const index = current();
            if (!index) return fail('UNAVAILABLE');
            const owner = index.owners.get(id);
            return owner ? success([...owner[direction]]) : fail('NO_TARGET');
        }
    };
}
