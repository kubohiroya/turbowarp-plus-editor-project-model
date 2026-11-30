import assert from 'node:assert/strict';
import {test} from 'node:test';
import {findDuplicateCode, type DuplicateCodeOptions, type DuplicateCodeUpdate} from '../dist/duplicate-code.js';
import type {SearchProject} from '../dist/project-search.js';

type Target = SearchProject['targets'][number];
type Block = NonNullable<ReturnType<Target['blocks']['getBlock']>>;
// A block written as [opcode, inputs]: a number or string is a literal in a shadow, an array is a
// C-block body, an object is a reporter. `fields` are plain field values; `variable` names a variable.
type Spec = {op: string; fields?: Record<string, string>; variable?: string; inputs?: Record<string, Input>};
type Input = number | string | Spec | Spec[];

function sprite(id: string, scripts: Spec[][], options: Partial<Target> = {}): Target {
    const blocks: Block[] = [];
    let count = 0;
    const add = (spec: Spec): string => {
        const block: Block = {id: `${id}-${count++}`, opcode: spec.op, fields: {}, inputs: {}};
        blocks.push(block);
        for (const [name, value] of Object.entries(spec.fields ?? {})) block.fields![name] = {value};
        if (spec.variable) block.fields!.VARIABLE = {id: `var-${spec.variable}`, value: spec.variable};
        for (const [name, input] of Object.entries(spec.inputs ?? {})) {
            if (Array.isArray(input)) block.inputs![name] = {block: chain(input)};
            else if (typeof input === 'object') block.inputs![name] = {block: add(input)};
            else {
                const shadow: Block = {id: `${id}-${count++}`, opcode: 'math_number', shadow: true,
                    fields: {NUM: {value: input}}};
                blocks.push(shadow);
                block.inputs![name] = {block: shadow.id, shadow: shadow.id};
            }
        }
        return block.id;
    };
    const chain = (specs: Spec[]) => {
        const ids = specs.map(add);
        ids.forEach((blockId, i) => {
            if (ids[i + 1]) blocks.find(block => block.id === blockId)!.next = ids[i + 1];
        });
        return ids[0];
    };
    const tops = scripts.map(chain);
    return {
        id, isOriginal: true, isStage: false, getName: () => id, variables: {},
        getCostumes: () => [], getSounds: () => [],
        blocks: {getScripts: () => tops, getBlock: blockId => blocks.find(block => block.id === blockId)},
        ...options
    };
}

const move = (steps: number): Spec => ({op: 'motion_movesteps', inputs: {STEPS: steps}});
const turn = (degrees: number): Spec => ({op: 'motion_turnright', inputs: {DEGREES: degrees}});
const op = (name: string): Spec => ({op: name});
const set = (variable: string, value: number): Spec => ({op: 'data_setvariableto', variable, inputs: {VALUE: value}});
const change = (variable: string, value: number): Spec => ({op: 'data_changevariableby', variable, inputs: {VALUE: value}});
const read = (variable: string): Spec => ({op: 'data_variable', variable});

const instant = async () => {};

async function run(project: SearchProject, options: DuplicateCodeOptions = {}) {
    const updates: DuplicateCodeUpdate[] = [];
    for await (const update of findDuplicateCode(project, {yieldControl: instant, ...options})) updates.push(update);
    return updates;
}
async function last(project: SearchProject, options: DuplicateCodeOptions = {}) {
    const updates = await run(project, options);
    assert.equal(updates.at(-1)!.complete, true);
    return updates.at(-1)!.groups;
}
const shape = (groups: Awaited<ReturnType<typeof last>>) =>
    groups.map(group => [group.blockCount, group.occurrences.map(item => `${item.targetId}:${item.topBlockId}`)]);

test('the three strictness levels compare literals and names differently, across sprites', async () => {
    const steps = (a: number) => [op('event_whenflagclicked'), move(a), turn(15), move(10), turn(15)];
    const project = {targets: [
        sprite('stage', [steps(10)], {isStage: true}),
        sprite('cat', [steps(10)]),
        sprite('dog', [steps(99)])
    ]};
    assert.deepEqual(shape(await last(project)),
        [[5, ['stage:stage-0', 'cat:cat-0', 'dog:dog-0']]], 'structure is the default');
    assert.deepEqual(shape(await last(project, {strictness: 'renamed'})),
        [[5, ['stage:stage-0', 'cat:cat-0', 'dog:dog-0']]]);
    assert.deepEqual(shape(await last(project, {strictness: 'exact'})), [[5, ['stage:stage-0', 'cat:cat-0']]]);
    assert.deepEqual(shape(await last(project, {scope: {targetIds: ['cat', 'dog']}})),
        [[5, ['cat:cat-0', 'dog:dog-0']]]);
    assert.deepEqual(await last(project, {scope: {targetIds: ['cat']}}), []);
});

test('renamed matches only names that correspond one to one', async () => {
    const body = (a: string, b: string, c: string) => [set(a, 0), change(b, 1), set(c, 2), change(a, 3), op('looks_show')];
    const project = {targets: [
        sprite('x', [body('score', 'speed', 'score')]),
        sprite('y', [body('点', '速さ', '点')]),
        sprite('z', [body('点', '速さ', '速さ')])
    ]};
    assert.deepEqual(shape(await last(project, {strictness: 'renamed'})), [[5, ['x:x-0', 'y:y-0']]]);
    assert.deepEqual(await last(project, {strictness: 'exact'}), []);
    assert.deepEqual(shape(await last(project, {strictness: 'structure'})), [[5, ['x:x-0', 'y:y-0', 'z:z-0']]]);

    const tail = {targets: [
        sprite('x', [[...body('a', 'b', 'a'), set('a', 4)]]),
        sprite('y', [[...body('c', 'd', 'c'), set('d', 4)]])
    ]};
    assert.deepEqual(shape(await last(tail, {strictness: 'renamed'})), [[5, ['x:x-0', 'y:y-0']]],
        'the shared run is kept when one block more breaks the correspondence');
    assert.deepEqual(shape(await last(tail, {strictness: 'structure'})), [[6, ['x:x-0', 'y:y-0']]]);
});

test('minBlocks counts nested blocks, and the boundary is inclusive', async () => {
    const script = () => [op('event_whenflagclicked'), {op: 'control_repeat', inputs: {TIMES: 10, SUBSTACK: [
        {op: 'looks_say', inputs: {MESSAGE: {op: 'operator_add', inputs: {NUM1: read('a'), NUM2: 1}}}}
    ]}}];
    const project = {targets: [sprite('a', [script()]), sprite('b', [script()])]};
    assert.deepEqual(shape(await last(project, {minBlocks: 5})), [[5, ['a:a-0', 'b:b-0']]]);
    assert.deepEqual(await last(project, {minBlocks: 6}), []);
    assert.deepEqual(shape(await last(project, {minBlocks: 3})), [[5, ['a:a-0', 'b:b-0']]],
        'the repeat body and the reporters lie inside the whole script');
});

test('C-block bodies and reporters are found inside different surroundings', async () => {
    const body = () => [move(10), turn(15), move(10), turn(15), op('looks_show')];
    const expression = (): Spec => ({op: 'operator_multiply', inputs: {
        NUM1: {op: 'operator_add', inputs: {NUM1: read('x'), NUM2: read('y')}},
        NUM2: {op: 'operator_subtract', inputs: {NUM1: read('x'), NUM2: read('y')}}
    }});
    const project = {targets: [
        sprite('a', [[{op: 'control_if', inputs: {SUBSTACK: body()}}], [{op: 'looks_say', inputs: {MESSAGE: expression()}}]]),
        sprite('b', [[op('event_whenflagclicked'), {op: 'control_forever', inputs: {SUBSTACK: body()}}],
            [{op: 'looks_think', inputs: {MESSAGE: expression()}}]])
    ]};
    assert.deepEqual(shape(await last(project, {strictness: 'exact'})), [
        [7, ['a:a-11', 'b:b-12']],
        [5, ['a:a-1', 'b:b-2']]
    ]);
});

test('duplicates inside a larger duplicate are not reported unless they also occur elsewhere', async () => {
    const part = () => [op('a1'), op('a2'), op('a3'), op('a4'), op('a5')];
    const whole = () => [...part(), op('b1'), op('b2'), op('b3')];
    const project = {targets: [sprite('one', [whole(), whole()]), sprite('two', [[op('c1'), ...part()]])]};
    const groups = await last(project);
    assert.deepEqual(shape(groups), [[8, ['one:one-0', 'one:one-8']], [5, ['one:one-0', 'one:one-8', 'two:two-1']]]);
    assert.deepEqual(groups[0].occurrences[0], {targetId: 'one', topBlockId: 'one-0', endBlockId: 'one-7', blockCount: 8});
    assert.deepEqual(shape(await last({targets: [sprite('one', [whole(), whole()])]})), [[8, ['one:one-0', 'one:one-8']]]);
});

test('groups are ordered by block count times occurrences', async () => {
    const run5 = (p: string) => [1, 2, 3, 4, 5].map(i => op(`${p}${i}`));
    const run7 = (p: string) => [1, 2, 3, 4, 5, 6, 7].map(i => op(`${p}${i}`));
    const project = {targets: [
        sprite('s', [run7('long'), run7('long'), run5('many'), run5('many'), run5('many')])
    ]};
    assert.deepEqual((await last(project)).map(group => [group.blockCount, group.occurrences.length]), [[5, 3], [7, 2]]);
});

test('progress is reported per batch, and a larger group replaces one found earlier', async () => {
    const x = () => [op('a1'), op('a2'), op('a3'), op('a4'), op('a5')];
    const script = () => [...x(), op('y1'), op('y2'), op('y3'), ...x()];
    const project = {targets: [sprite('s', [script(), script(), [op('z1')]])]};
    const updates = await run(project, {batchBlocks: 1});
    assert.deepEqual(updates.map(update => [update.progress.done, update.progress.total, update.complete]),
        [[1, 3, false], [2, 3, false], [3, 3, true]]);
    const [first, second, third] = updates;
    assert.deepEqual(shape(first.groups), [[5, ['s:s-0', 's:s-8']]]);
    assert.deepEqual(shape(second.groups), [[13, ['s:s-0', 's:s-13']]]);
    assert.deepEqual(second.replaced, [{id: first.groups[0].id, replacedBy: [second.groups[0].id]}]);
    assert.deepEqual(third.groups, second.groups);
    assert.deepEqual(third.replaced, []);
});

test('aborting keeps the groups already delivered and ends the search', async () => {
    const script = () => [op('a1'), op('a2'), op('a3'), op('a4'), op('a5')];
    const project = {targets: [sprite('a', [script()]), sprite('b', [script()]), sprite('c', [script()])]};
    const controller = new AbortController();
    const updates: DuplicateCodeUpdate[] = [];
    for await (const update of findDuplicateCode(project, {batchBlocks: 1, signal: controller.signal, yieldControl: instant})) {
        updates.push(update);
        if (update.groups.length) controller.abort();
    }
    assert.equal(updates.length, 2);
    assert.deepEqual(updates[1].progress, {done: 2, total: 3});
    assert.equal(updates[1].complete, false);
    assert.deepEqual(shape(updates[1].groups), [[5, ['a:a-0', 'b:b-0']]]);

    const aborted = new AbortController();
    aborted.abort();
    assert.deepEqual(await run(project, {signal: aborted.signal}), []);
});

test('an empty project completes at once, and clones are skipped', async () => {
    assert.deepEqual(await run({targets: []}), [{progress: {done: 0, total: 0}, groups: [], replaced: [], complete: true}]);
    const script = () => [op('a1'), op('a2'), op('a3'), op('a4'), op('a5')];
    const original = sprite('a', [script()]);
    assert.deepEqual(await last({targets: [original, {...original, id: 'clone', isOriginal: false}]}), []);
});
