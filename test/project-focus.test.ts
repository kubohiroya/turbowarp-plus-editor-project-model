import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseProjectFocus, projectFocusErrorText, resolveProjectFocus, scriptBlocksInOrder, scriptsInReadingOrder,
    type FocusProject} from '../dist/project-focus.js';

type Target = FocusProject['targets'][number];
type Block = NonNullable<ReturnType<Target['blocks']['getBlock']>>;

function target(id: string, name: string, scripts: string[], blocks: Block[], options: Partial<Target> = {}): Target {
    return {
        id, isOriginal: true, isStage: false, getName: () => name,
        blocks: {getScripts: () => scripts, getBlock: blockId => blocks.find(block => block.id === blockId)},
        ...options
    };
}

// Two scripts stored lower one first. The upper script: when flag clicked → if <touching?> then move (10) steps,
// with `say (answer)` after the if.
const sprite = target('sprite-id', 'Cat', ['lower', 'flag'], [
    {id: 'lower', opcode: 'event_whenkeypressed', topLevel: true, x: 0, y: 300},
    {id: 'flag', opcode: 'event_whenflagclicked', topLevel: true, x: 40, y: 10, next: 'if'},
    {id: 'if', opcode: 'control_if', next: 'say', inputs: {CONDITION: {block: 'touching'}, SUBSTACK: {block: 'move'}}},
    {id: 'touching', opcode: 'sensing_touchingobject', inputs: {TOUCHINGOBJECTMENU: {block: 'menu', shadow: 'menu'}}},
    {id: 'menu', opcode: 'sensing_touchingobjectmenu', shadow: true},
    {id: 'move', opcode: 'motion_movesteps', inputs: {STEPS: {block: 'ten', shadow: 'ten'}}},
    {id: 'ten', opcode: 'math_number', shadow: true},
    {id: 'say', opcode: 'looks_say', inputs: {MESSAGE: {block: 'answer', shadow: 'text'}}},
    {id: 'answer', opcode: 'sensing_answer'},
    {id: 'text', opcode: 'text', shadow: true}
]);
const stage = target('stage-id', 'Stage', ['backdrop'], [
    {id: 'backdrop', opcode: 'event_whenbackdropswitchesto', topLevel: true, x: 0, y: 0}
], {isStage: true});
const clone = {...sprite, id: 'clone-id', isOriginal: false};
const project: FocusProject = {targets: [stage, clone, sprite]};

test('a query without focus parameters asks for nothing', () => {
    assert.equal(parseProjectFocus('?project_url=https://example.com/a.sb3'), undefined);
});

test('the focus file is project.json by default and accepts the project folder file', () => {
    assert.deepEqual(parseProjectFocus('?focus_target=Cat&focus_block=say'),
        {file: 'project.json', target: 'Cat', block: 'say', script: undefined, index: undefined, opcode: undefined});
    assert.equal((parseProjectFocus('?focus=./project.source.json&focus_target=Cat&focus_block=say') as {file: string}).file,
        'project.source.json');
    assert.deepEqual(parseProjectFocus('?focus=assets/a.svg&focus_target=Cat&focus_block=say'),
        {error: 'unsupported-file', detail: 'assets/a.svg'});
});

test('a script place defaults to its first block, and numbers must be positive integers', () => {
    assert.deepEqual(parseProjectFocus('?focus_target=_stage_&focus_script=2'),
        {file: 'project.json', target: '_stage_', block: undefined, script: 2, index: 1, opcode: undefined});
    assert.deepEqual(parseProjectFocus('?focus_target=Cat&focus_script=0'), {error: 'invalid-number'});
    assert.deepEqual(parseProjectFocus('?focus_target=Cat&focus_script=1.5'), {error: 'invalid-number'});
    assert.deepEqual(parseProjectFocus('?focus_target=Cat'), {error: 'missing-location'});
    assert.deepEqual(parseProjectFocus('?focus_target=Cat&focus_index=2'), {error: 'missing-location'});
    assert.deepEqual(parseProjectFocus('?focus_block=say'), {error: 'missing-location'});
});

test('scripts are read top to bottom and blocks along the stack with their inputs, without shadows', () => {
    assert.deepEqual(scriptsInReadingOrder(sprite), ['flag', 'lower']);
    assert.deepEqual(scriptBlocksInOrder(sprite, 'flag'), ['flag', 'if', 'touching', 'move', 'say', 'answer']);
});

test('a block is found by id or by place, in the original sprite or the stage', () => {
    assert.deepEqual(resolveProjectFocus(project, {file: 'project.json', target: 'Cat', block: 'move'}),
        {targetId: 'sprite-id', blockId: 'move'});
    assert.deepEqual(resolveProjectFocus(project, {file: 'project.json', target: 'Cat', script: 1, index: 4}),
        {targetId: 'sprite-id', blockId: 'move'});
    assert.deepEqual(resolveProjectFocus(project, {file: 'project.json', target: 'Cat', script: 2, index: 1}),
        {targetId: 'sprite-id', blockId: 'lower'});
    assert.deepEqual(resolveProjectFocus(project, {file: 'project.json', target: '_stage_', script: 1, index: 1}),
        {targetId: 'stage-id', blockId: 'backdrop'});
});

test('a link that no longer matches the project is refused with the reason', () => {
    const request = {file: 'project.json' as const, target: 'Cat'};
    assert.deepEqual(resolveProjectFocus(project, {...request, target: 'Dog', block: 'move'}), {error: 'target-not-found', detail: 'Dog'});
    assert.deepEqual(resolveProjectFocus(project, {...request, script: 3, index: 1}), {error: 'script-not-found', detail: '3'});
    assert.deepEqual(resolveProjectFocus(project, {...request, script: 1, index: 7}), {error: 'block-not-found', detail: '1:7'});
    assert.deepEqual(resolveProjectFocus(project, {...request, block: 'ten'}), {error: 'block-not-found', detail: 'ten'});
    assert.deepEqual(resolveProjectFocus(project, {...request, block: 'move', opcode: 'looks_say'}),
        {error: 'opcode-mismatch', detail: 'motion_movesteps'});
    assert.deepEqual(resolveProjectFocus(project, {...request, block: 'say', script: 1, index: 4}),
        {error: 'location-mismatch', detail: 'say'});
    assert.deepEqual(resolveProjectFocus(project, {...request, block: 'move', script: 1, index: 4, opcode: 'motion_movesteps'}),
        {targetId: 'sprite-id', blockId: 'move'});
});

test('the notice names the reason in the editor language', () => {
    assert.equal(projectFocusErrorText({error: 'target-not-found', detail: 'Dog'}, 'ja'), 'リンクが指すスプライトが作品にありません（Dog）');
    assert.equal(projectFocusErrorText({error: 'missing-location'}, 'en'), 'The link does not say which block to show');
});
