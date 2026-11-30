// Finds code that appears more than once in a project, without a VM, GUI or React. The project
// comes in as the same structural type the project search takes.
//
// Each script becomes a list of "stacks": the top-level chain, every C-block body and every
// reporter in an input. Every block gets a shape number that stands for its opcode and the shape
// of everything under it, as far as the chosen strictness compares it. A run of consecutive blocks
// in one stack is a fragment; fragments with the same run of shapes, at least `minBlocks` blocks in
// all, form a group. A group whose every occurrence lies inside an occurrence of a larger group is
// not reported.
import type {SearchProject} from './project-search.ts';

type Target = SearchProject['targets'][number];
type Block = NonNullable<ReturnType<Target['blocks']['getBlock']>>;
type Field = NonNullable<Block['fields']>[string];

/**
 * - `exact`: field values and literals must match too.
 * - `renamed`: variables, lists, messages, custom block names and literals may differ, but the
 *   names must correspond one to one across the occurrences.
 * - `structure`: only opcodes and the shape of inputs are compared.
 */
export type DuplicateStrictness = 'exact' | 'renamed' | 'structure';
/** The whole project (the stage and every original sprite), or only the targets with these ids. */
export type DuplicateScope = 'project' | {targetIds: readonly string[]};
export type DuplicateCodeOptions = {
    /** Default `structure`. */
    strictness?: DuplicateStrictness;
    /** The fewest blocks a reported duplicate has, counting nested blocks but not shadows. Default 5. */
    minBlocks?: number;
    /** Default `project`. */
    scope?: DuplicateScope;
    /** Stops the search between batches. Every update yielded before that stays valid. */
    signal?: AbortSignal;
    /** About how many blocks to read between updates. Default 1000. */
    batchBlocks?: number;
    /** Awaited between batches so the caller's thread can paint. Default: a zero-delay timer. */
    yieldControl?: () => Promise<void>;
};
export type DuplicateOccurrence = {
    targetId: string;
    /** The first block of the run of blocks. */
    topBlockId: string;
    /** The last block of the run at the same level as `topBlockId` (the same block for one block). */
    endBlockId: string;
    blockCount: number;
};
export type DuplicateGroup = {
    /** Stays the same for one search while the group gains occurrences. */
    id: string;
    blockCount: number;
    /** In project order: target order, then script order. */
    occurrences: DuplicateOccurrence[];
};
/**
 * A group from the previous update that now lies inside larger groups. `replacedBy` names the groups
 * in the new list that contain it; it is empty in the rare case the containing run is not itself listed.
 */
export type DuplicateReplacement = {id: string; replacedBy: string[]};
export type DuplicateCodeUpdate = {
    /** Scripts read so far, out of the scripts in scope. */
    progress: {done: number; total: number};
    /** Every group found so far, by block count × occurrences, largest first. Replaces the previous list. */
    groups: DuplicateGroup[];
    /** Groups in the previous update's list that this list drops because larger groups contain them. */
    replaced: DuplicateReplacement[];
    /** True on the last update of a search that ran to the end. */
    complete: boolean;
};

export const duplicateCodeDefaults = {strictness: 'structure', minBlocks: 5, batchBlocks: 1000} as const;

type Entry = {blockId: string; shape: number; size: number; refs: string[]};
type Stack = {id: number; targetId: string; entries: Entry[]; parent?: {stack: Stack; index: number}};
// `pattern` numbers the names a run uses by first use (always 0 unless strictness is `renamed`), so
// two runs with equal patterns use names that correspond one to one.
type Occurrence = {stack: Stack; start: number; length: number; blockCount: number; pattern: number};
type Candidate = {id: string; blockCount: number; occurrences: Occurrence[]};
type Walk = {stack: Stack; start: number; end: number; blockCount: number; node: TrieNode;
    names: Map<string, number>; pattern: number};
type TrieNode = {id: number; parent?: TrieNode; occurrences?: Occurrence[]; waiting?: Walk; longest?: TrieNode};
// Trie edges are keyed by node id × shapeSpace + shape, which stays an exact integer.
const shapeSpace = 2 ** 24;

const byName = <T>(record: Record<string, T> | undefined) =>
    Object.entries(record ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

class DuplicateIndex {
    private readonly shapes = new Map<string, number>();
    private readonly trie = new Map<number, TrieNode>();
    private readonly root: TrieNode = {id: 0};
    private readonly repeated = new Set<TrieNode>();
    private readonly patterns = new Map<number, number>();
    private stackCount = 0;
    private reported = new Set<string>();

    constructor(private readonly strictness: DuplicateStrictness, private readonly minBlocks: number) {}

    /** Reads one top-level script and returns how many blocks it had. */
    addScript(target: Target, topId: string, seen: Set<string>) {
        const stacks: Stack[] = [];
        const top = this.chain(target, topId, undefined, stacks, seen);
        for (const stack of stacks) this.addWindows(stack);
        return top.entries.reduce((sum, entry) => sum + entry.size, 0);
    }

    private shape(text: string) {
        let shape = this.shapes.get(text);
        if (shape === undefined) this.shapes.set(text, shape = this.shapes.size);
        return shape;
    }

    private chain(target: Target, firstId: string | undefined, parent: Stack['parent'], stacks: Stack[],
        seen: Set<string>): Stack {
        const stack: Stack = {id: this.stackCount++, targetId: target.id, entries: [], parent};
        stacks.push(stack);
        for (let id = firstId; id !== undefined && !seen.has(id);) {
            const block = target.blocks.getBlock(id);
            if (!block || block.shadow) break;
            seen.add(id);
            stack.entries.push(this.block(target, block, stack, stacks, seen));
            id = block.next;
        }
        return stack;
    }

    private field(parts: string[], refs: string[], block: Block, name: string, field: Field) {
        const value = String(field.value);
        if (this.strictness === 'exact') return parts.push(`${name}:${value}`);
        if (this.strictness === 'structure') return;
        const reference = typeof field.id === 'string' ||
            (name === 'VALUE' && block.opcode.startsWith('argument_reporter_'));
        if (reference) {
            parts.push(`${name}:?`);
            refs.push(`${name}\u0000${value}`);
        } else if (!block.shadow) parts.push(`${name}:${value}`);
    }

    private mutation(parts: string[], refs: string[], block: Block) {
        const proccode = block.mutation?.proccode;
        if (proccode === undefined || this.strictness === 'structure') return;
        if (this.strictness === 'exact') parts.push(`proc:${proccode}`);
        else {
            parts.push('proc:?');
            refs.push(`proc\u0000${proccode}`);
        }
    }

    // A shadow (a literal or a menu) is part of its parent's shape and is not counted as a block.
    private shadow(target: Target, block: Block, refs: string[], seen: Set<string>): string {
        seen.add(block.id);
        const parts = [block.opcode];
        for (const [name, field] of byName(block.fields)) this.field(parts, refs, block, name, field);
        this.mutation(parts, refs, block);
        for (const [label, input] of this.inputs(block)) {
            const child = target.blocks.getBlock(input.block);
            parts.push(`${label}=${child?.shadow ? `(${this.shadow(target, child, refs, seen)})` : ''}`);
        }
        return parts.join('|');
    }

    // The inputs of a custom block are keyed by random argument ids, so they are compared by position.
    private inputs(block: Block): [string, {block?: string}][] {
        const inputs = block.opcode.startsWith('procedures_') ?
            Object.values(block.inputs ?? {}).map((input, index) => [`#${index}`, input] as [string, {block?: string}]) :
            byName(block.inputs);
        return inputs;
    }

    private block(target: Target, block: Block, stack: Stack, stacks: Stack[], seen: Set<string>): Entry {
        const entry: Entry = {blockId: block.id, shape: 0, size: 1, refs: []};
        const parts = [block.opcode];
        for (const [name, field] of byName(block.fields)) this.field(parts, entry.refs, block, name, field);
        this.mutation(parts, entry.refs, block);
        const index = stack.entries.length;
        for (const [label, input] of this.inputs(block)) {
            const child = target.blocks.getBlock(input.block);
            if (!child || seen.has(child.id)) parts.push(`${label}=`);
            else if (child.shadow) parts.push(`${label}=(${this.shadow(target, child, entry.refs, seen)})`);
            else {
                const inner = this.chain(target, child.id, {stack, index}, stacks, seen);
                parts.push(`${label}=[${inner.entries.map(item => item.shape).join(',')}]`);
                for (const item of inner.entries) {
                    entry.size += item.size;
                    entry.refs.push(...item.refs);
                }
            }
        }
        entry.shape = this.shape(parts.join('|'));
        return entry;
    }

    // Every run of blocks is a path in a trie of shapes. A walk that reaches a node no other walk
    // has reached stops there and waits; only when a later walk arrives does it go one step further.
    // So code that occurs once costs one step per block, and only repeated runs are extended.
    private addWindows(stack: Stack) {
        for (let start = 0; start < stack.entries.length; start++) {
            const pending: Walk[] = [{stack, start, end: start, blockCount: 0, node: this.root, names: new Map(), pattern: 0}];
            while (pending.length) this.walk(pending.pop()!, pending);
        }
    }

    private walk(walk: Walk, pending: Walk[]) {
        const {entries} = walk.stack;
        while (walk.end < entries.length) {
            const entry = entries[walk.end++];
            walk.blockCount += entry.size;
            for (const ref of entry.refs) {
                let number = walk.names.get(ref);
                if (number === undefined) walk.names.set(ref, number = walk.names.size);
                const step = walk.pattern * shapeSpace + number;
                let pattern = this.patterns.get(step);
                if (pattern === undefined) this.patterns.set(step, pattern = this.patterns.size + 1);
                walk.pattern = pattern;
            }
            const key = walk.node.id * shapeSpace + entry.shape;
            let node = this.trie.get(key);
            const fresh = !node;
            if (!node) this.trie.set(key, node = {id: this.trie.size + 1, parent: walk.node});
            else if (node.waiting) {
                pending.push(node.waiting);
                node.waiting = undefined;
            }
            walk.node = node;
            if (walk.blockCount >= this.minBlocks) {
                const occurrence = {stack: walk.stack, start: walk.start, length: walk.end - walk.start,
                    blockCount: walk.blockCount, pattern: walk.pattern};
                if (node.occurrences) {
                    node.occurrences.push(occurrence);
                    this.repeated.add(node);
                } else node.occurrences = [occurrence];
                const {parent} = node;
                if (parent && (parent.longest?.occurrences?.length ?? 0) < node.occurrences.length) parent.longest = node;
            }
            if (fresh) {
                if (walk.end < entries.length) node.waiting = walk;
                return;
            }
        }
    }

    // A run whose every occurrence goes on with the same next block (and, under `renamed`, splits by
    // names no further) lies inside that longer run.
    private extendsWhole(node: TrieNode) {
        const longer = node.longest?.occurrences;
        if (longer?.length !== node.occurrences!.length) return false;
        if (this.strictness === 'renamed' &&
            new Set(longer.map(item => item.pattern)).size !== new Set(node.occurrences!.map(item => item.pattern)).size) {
            return false;
        }
        longer.sort(compareOccurrences);
        return longer.every((occurrence, i) => i === 0 || longer[i - 1].stack !== occurrence.stack ||
            longer[i - 1].start + longer[i - 1].length <= occurrence.start);
    }

    private candidates() {
        const candidates: Candidate[] = [];
        for (const node of this.repeated) {
            if (this.extendsWhole(node)) continue;
            const buckets = new Map<number, Occurrence[]>();
            for (const occurrence of node.occurrences!.sort(compareOccurrences)) {
                const key = occurrence.pattern;
                const bucket = buckets.get(key);
                if (bucket) bucket.push(occurrence);
                else buckets.set(key, [occurrence]);
            }
            for (const [key, bucket] of buckets) {
                const occurrences: Occurrence[] = [];
                for (const occurrence of bucket) {
                    const last = occurrences.at(-1);
                    if (last?.stack === occurrence.stack && occurrence.start < last.start + last.length) continue;
                    occurrences.push(occurrence);
                }
                if (occurrences.length < 2) continue;
                let id = `d${node.id}`;
                if (this.strictness === 'renamed') id += `.${key}`;
                candidates.push({id, blockCount: occurrences[0].blockCount, occurrences});
            }
        }
        return candidates.sort((a, b) => b.blockCount - a.blockCount || compareOccurrences(a.occurrences[0], b.occurrences[0]));
    }

    /** Groups every script read so far, dropping those that larger groups contain. */
    update(done: number, total: number, complete: boolean): DuplicateCodeUpdate {
        const accepted = new Map<Stack, {occurrence: Occurrence; id: string}[]>();
        const containing = (occurrence: Occurrence) => {
            let stack: Stack | undefined = occurrence.stack;
            let start = occurrence.start;
            let end = start + occurrence.length;
            while (stack) {
                for (const outer of accepted.get(stack) ?? []) {
                    if (outer.occurrence.start <= start && end <= outer.occurrence.start + outer.occurrence.length) {
                        return outer.id;
                    }
                }
                start = stack.parent?.index ?? 0;
                end = start + 1;
                stack = stack.parent?.stack;
            }
        };
        const groups: Candidate[] = [];
        const replacedBy = new Map<string, string[]>();
        for (const candidate of this.candidates()) {
            const outer = new Set<string>();
            for (const occurrence of candidate.occurrences) {
                const id = containing(occurrence);
                if (id === undefined) {
                    outer.clear();
                    break;
                }
                outer.add(id);
            }
            if (outer.size) {
                replacedBy.set(candidate.id, [...outer]);
                continue;
            }
            groups.push(candidate);
            for (const occurrence of candidate.occurrences) {
                const list = accepted.get(occurrence.stack);
                if (list) list.push({occurrence, id: candidate.id});
                else accepted.set(occurrence.stack, [{occurrence, id: candidate.id}]);
            }
        }
        groups.sort((a, b) => b.blockCount * b.occurrences.length - a.blockCount * a.occurrences.length ||
            b.blockCount - a.blockCount || compareOccurrences(a.occurrences[0], b.occurrences[0]));
        const ids = new Set(groups.map(group => group.id));
        const replaced = [...this.reported].filter(id => !ids.has(id))
            .map(id => ({id, replacedBy: replacedBy.get(id) ?? []}));
        this.reported = ids;
        return {
            progress: {done, total},
            groups: groups.map(group => ({
                id: group.id,
                blockCount: group.blockCount,
                occurrences: group.occurrences.map(occurrence => ({
                    targetId: occurrence.stack.targetId,
                    topBlockId: occurrence.stack.entries[occurrence.start].blockId,
                    endBlockId: occurrence.stack.entries[occurrence.start + occurrence.length - 1].blockId,
                    blockCount: occurrence.blockCount
                }))
            })),
            replaced,
            complete
        };
    }
}

const compareOccurrences = (a: Occurrence, b: Occurrence) => a.stack.id - b.stack.id || a.start - b.start;

const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/**
 * Searches the project for duplicate code a batch at a time. Each update carries the progress and
 * every group found so far; stop iterating, or abort `signal`, to cancel and keep the last update.
 */
export async function* findDuplicateCode(project: SearchProject, options: DuplicateCodeOptions = {}):
    AsyncGenerator<DuplicateCodeUpdate, void, undefined> {
    const strictness = options.strictness ?? duplicateCodeDefaults.strictness;
    const minBlocks = Number.isFinite(options.minBlocks) ?
        Math.max(1, Math.floor(options.minBlocks!)) : duplicateCodeDefaults.minBlocks;
    const batchBlocks = Number.isFinite(options.batchBlocks) ?
        Math.max(1, Math.floor(options.batchBlocks!)) : duplicateCodeDefaults.batchBlocks;
    const yieldControl = options.yieldControl ?? nextTask;
    const {signal, scope = 'project'} = options;
    const ids = scope === 'project' ? undefined : new Set(scope.targetIds);
    const targets = project.targets.filter(target => target.isOriginal && (!ids || ids.has(target.id)));
    const scripts = targets.flatMap(target => target.blocks.getScripts().map(id => ({target, id})));
    const index = new DuplicateIndex(strictness, minBlocks);
    const seen = new Map<Target, Set<string>>();
    if (signal?.aborted) return;
    let done = 0;
    do {
        for (let blocks = 0; done < scripts.length && blocks < batchBlocks; done++) {
            const {target, id} = scripts[done];
            let targetSeen = seen.get(target);
            if (!targetSeen) seen.set(target, targetSeen = new Set());
            blocks += Math.max(1, index.addScript(target, id, targetSeen));
        }
        yield index.update(done, scripts.length, done === scripts.length);
        if (done === scripts.length) return;
        await yieldControl();
    } while (!signal?.aborted);
}
