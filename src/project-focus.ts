// SPDX-License-Identifier: MPL-2.0
/**
 * A place in a project that a link asks the editor to show: a file inside the SB3 archive (or the
 * expanded project folder) and a location in it. For the project's JSON, the location is a block of
 * the stage or of a sprite, named by its id or by its place among the target's scripts.
 *
 * Query parameters (all optional; without `focus_target` there is no request):
 * - `focus`: the file. `project.json` (SB3) and `project.source.json` (project folder) are the same
 *   format; it defaults to `project.json`.
 * - `focus_target`: the sprite's name, or `_stage_` for the stage.
 * - `focus_block`: the block's id as written in the file.
 * - `focus_script`: the script's place, counted from 1 in reading order (top to bottom, then left
 *   to right, by the script's position in the code area).
 * - `focus_index`: the block's place in that script, counted from 1 (default 1): the script's own
 *   blocks top to bottom, each followed by the blocks inside its inputs, in the order the block
 *   stores its inputs. Shadow blocks (the fields of an input) are not counted.
 * - `focus_opcode`: the block's opcode, to check that the link still points at the block it meant.
 */

export const projectFocusFiles = ['project.json', 'project.source.json'] as const;
export const projectFocusStage = '_stage_';

export type ProjectFocusRequest = {
    file: (typeof projectFocusFiles)[number];
    target: string;
    block?: string;
    script?: number;
    index?: number;
    opcode?: string;
};
export type ProjectFocusErrorCode = 'unsupported-file' | 'missing-location' | 'invalid-number' | 'target-not-found' |
    'script-not-found' | 'block-not-found' | 'opcode-mismatch' | 'location-mismatch';
export type ProjectFocusError = {error: ProjectFocusErrorCode; detail?: string};
export type ProjectFocusLocation = {targetId: string; blockId: string};

type Input = {block?: string; shadow?: string};
type Block = {id: string; opcode: string; next?: string | null; shadow?: boolean; topLevel?: boolean; x?: number; y?: number;
    inputs?: Record<string, Input>};
type Target = {
    id: string;
    isStage: boolean;
    isOriginal: boolean;
    getName(): string;
    blocks: {getScripts(): string[]; getBlock(id: string | undefined): Block | undefined};
};
export type FocusProject = {targets: Target[]};

const parameters = ['focus', 'focus_target', 'focus_block', 'focus_script', 'focus_index', 'focus_opcode'];

const place = (value: string | null) => {
    if (value === null) return undefined;
    return /^[1-9][0-9]{0,8}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
};

/**
 * Read a focus request from a page's query. `undefined` when the query asks for none; an error when it
 * asks for one this editor cannot read.
 */
export function parseProjectFocus(search: string | URLSearchParams): ProjectFocusRequest | ProjectFocusError | undefined {
    const query = typeof search === 'string' ? new URLSearchParams(search) : search;
    if (!parameters.some(name => query.has(name))) return undefined;
    const file = (query.get('focus') ?? 'project.json').trim().replace(/^\.?\/+/, '');
    if (!(projectFocusFiles as readonly string[]).includes(file)) return {error: 'unsupported-file', detail: file};
    const target = query.get('focus_target') ?? '';
    const block = query.get('focus_block')?.trim() || undefined;
    const script = place(query.get('focus_script'));
    const index = place(query.get('focus_index'));
    if (Number.isNaN(script) || Number.isNaN(index)) return {error: 'invalid-number'};
    if (!target || (!block && script === undefined) || (index !== undefined && script === undefined)) {
        return {error: 'missing-location'};
    }
    const opcode = query.get('focus_opcode')?.trim() || undefined;
    return {file: file as ProjectFocusRequest['file'], target, block, script,
        index: script === undefined ? undefined : index ?? 1, opcode};
}

export function isProjectFocusError(value: unknown): value is ProjectFocusError {
    return typeof value === 'object' && value !== null && 'error' in value;
}

/** The target a request names: the stage for `_stage_`, otherwise the original sprite with that name. */
export function findFocusTarget(project: FocusProject, name: string) {
    const originals = project.targets.filter(target => target.isOriginal);
    if (name === projectFocusStage) return originals.find(target => target.isStage);
    return originals.find(target => !target.isStage && target.getName() === name);
}

/** A target's scripts in reading order: top to bottom, then left to right. Ties keep the stored order. */
export function scriptsInReadingOrder(target: Target) {
    return target.blocks.getScripts()
        .map((id, order) => ({id, order, block: target.blocks.getBlock(id)}))
        .filter((item): item is {id: string; order: number; block: Block} => Boolean(item.block) && !item.block!.shadow)
        .sort((a, b) => (a.block.y ?? 0) - (b.block.y ?? 0) || (a.block.x ?? 0) - (b.block.x ?? 0) || a.order - b.order)
        .map(item => item.id);
}

/** The blocks of a script in the order `focus_index` counts them, without shadows. */
export function scriptBlocksInOrder(target: Target, scriptId: string) {
    const result: string[] = [];
    const seen = new Set<string>();
    const visit = (id: string | null | undefined) => {
        // A stack is walked along `next`; inputs recurse, which nest only as deep as the script does.
        for (let current = id ?? undefined; current && !seen.has(current); ) {
            seen.add(current);
            const block = target.blocks.getBlock(current);
            if (!block) return;
            if (!block.shadow) result.push(block.id);
            for (const input of Object.values(block.inputs ?? {})) {
                if (input.block && input.block !== input.shadow) visit(input.block);
            }
            current = block.next ?? undefined;
        }
    };
    visit(scriptId);
    return result;
}

/** Find the block a request names in a running project. */
export function resolveProjectFocus(project: FocusProject, request: ProjectFocusRequest): ProjectFocusLocation | ProjectFocusError {
    const target = findFocusTarget(project, request.target);
    if (!target) return {error: 'target-not-found', detail: request.target};
    let blockId = request.block;
    if (request.script !== undefined) {
        const script = scriptsInReadingOrder(target)[request.script - 1];
        if (!script) return {error: 'script-not-found', detail: String(request.script)};
        const counted = scriptBlocksInOrder(target, script)[(request.index ?? 1) - 1];
        if (!counted) return {error: 'block-not-found', detail: `${request.script}:${request.index ?? 1}`};
        if (blockId && blockId !== counted) return {error: 'location-mismatch', detail: blockId};
        blockId = counted;
    }
    const block = blockId ? target.blocks.getBlock(blockId) : undefined;
    if (!blockId || !block || block.shadow) return {error: 'block-not-found', detail: blockId};
    if (request.opcode && block.opcode !== request.opcode) return {error: 'opcode-mismatch', detail: block.opcode};
    return {targetId: target.id, blockId};
}

const errorTexts: Record<ProjectFocusErrorCode, [string, string]> = {
    'unsupported-file': ['リンクが指すファイルは開けません', 'The link points at a file this editor cannot open'],
    'missing-location': ['リンクにブロックの場所がありません', 'The link does not say which block to show'],
    'invalid-number': ['リンクのスクリプトかブロックの番号が正しくありません', 'The script or block number in the link is not valid'],
    'target-not-found': ['リンクが指すスプライトが作品にありません', 'The project has no sprite the link points at'],
    'script-not-found': ['リンクが指すスクリプトが作品にありません', 'The project has no script the link points at'],
    'block-not-found': ['リンクが指すブロックが作品にありません', 'The project has no block the link points at'],
    'opcode-mismatch': ['リンクが指すブロックが変わっています', 'The block the link points at has changed'],
    'location-mismatch': ['リンクのブロック ID と番号が別のブロックを指しています', 'The block id and the numbers in the link point at different blocks']
};

/** The notice for a request the editor could not show, in Japanese or English. */
export function projectFocusErrorText(error: ProjectFocusError, locale: string) {
    const ja = locale.startsWith('ja');
    const text = errorTexts[error.error][ja ? 0 : 1];
    if (!error.detail) return text;
    return ja ? `${text}（${error.detail}）` : `${text} (${error.detail})`;
}
