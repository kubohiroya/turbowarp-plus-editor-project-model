import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import {createCallerQueries, createMessageBlocks} from '../dist/message-queries.js';
import {createEventGraph} from '../dist/project-events.js';
import {scanProjectMessages} from '../dist/project-messages.js';

const event = {symbolId: 'a'};
const other = {symbolId: 'b'};
const unavailable = {ok: false, code: 'UNAVAILABLE'};

function changes() {
    const listeners = new Set<() => void>();
    return {
        on(listener: () => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        fire() { for (const listen of listeners) listen(); },
        listeners
    };
}

function setup() {
    const registered = changes(), changed = changes(), edited = changes();
    const ids = new Set(['a', 'b', 'private']);
    const symbols = {
        onChange: changed.on,
        resolveFor(value, request) {
            assert.equal(request.use, 'event');
            const id = typeof value === 'string' ? value.split(':')[0] : value?.$symbol;
            if (id === 'private') return {ok: false, code: 'OUT_OF_SCOPE'};
            return ids.has(id) ? {ok: true, value: {id}} : {ok: false, code: 'NOT_FOUND'};
        }
    };
    const fields = {EVENT: {value: 'a:Hit'}};
    const inputs = {EVENT: {block: 'menu', shadow: 'menu'}};
    const menu = id => ({opcode: 'menu', shadow: true, fields: {events: {value: id + ':Hit'}}});
    const raw = {
        standard: {opcode: 'event_whenbroadcastreceived', fields: {BROADCAST_OPTION: {value: 'Hit'}}},
        ordinary: {opcode: 'saved_whenReceived', fields, next: 'send'},
        send: {opcode: 'saved_sendAndWait', inputs, next: 'register'},
        register: {opcode: 'saved_subscribe', inputs},
        direct: {opcode: 'saved_sendToKey', inputs: {...inputs, KEY: {block: 'key', shadow: 'key'}}},
        targeted: {opcode: 'saved_whenAddressed', fields: {EVENT: {value: 'b:Hit'}}},
        missing: {opcode: 'saved_sendTo', inputs: {KEY: {block: 'key', shadow: 'key'}}},
        computed: {opcode: 'saved_send', inputs: {EVENT: {block: 'variable', shadow: 'menu'}}},
        lookalike: {opcode: 'not_saved_send', inputs},
        variable: {opcode: 'data_variable'},
        key: menu('b'),
        menu: menu('a')
    };
    let scans = 0;
    const owner = {
        id: 'cat', getName: () => 'Cat', isOriginal: true, isStage: false, variables: {},
        blocks: {
            getScripts() {
                scans++;
                return ['standard','ordinary','direct','targeted','missing','computed','lookalike'];
            },
            getBlock(id) { return raw[id] && {id, ...raw[id]}; }
        }
    };
    const project = {targets: [owner, {...owner, id: 'copy', isOriginal: false}]};
    const metadata = ['whenReceived','send','sendAndWait','subscribe','sendTo','sendToKey','whenAddressed']
        .map(operation => ({
            operation, opcode: 'saved_' + operation, eventField: 'EVENT',
            location: operation.startsWith('when') ? 'field' : 'input',
            waitsForCompletion: operation === 'sendAndWait',
            targeted: ['sendTo','sendToKey','whenAddressed'].includes(operation)
        }));
    const active = [];
    const live = () => ({
        subscriptions: () => ({ok: true, value: active}),
        receivers: () => ({ok: true, value: []}),
        sources: () => ({ok: true, value: []})
    });
    const host = {project, metadata, symbols, callerTargetId: owner.id, live,
        onEventsChange: registered.on, onProjectChange: edited.on};
    return {host, registered, changed, edited, ids, active, scans: () => scans};
}

test('uses exact saved opcodes and the active EVENT input, separate from KEY, standard messages and clones', () => {
    const {host, scans, ids, changed, edited} = setup();
    const graph = createEventGraph(host);
    assert.deepEqual(graph.senders(event).value.map(site => [site.blockId,site.scriptId,site.kind,site.wait]),
        [['send','ordinary','event',true], ['direct','direct','targeted',false]]);
    assert.deepEqual(graph.senders(other).value, []);
    assert.deepEqual(graph.receivers(other).value.map(site => site.kind), ['targeted']);
    assert.deepEqual(graph.receivers(event).value.map(site => site.kind), ['event']);
    assert.deepEqual(graph.unresolved().value.map(site => [site.blockId,site.reason]),
        [['missing','unresolved'],['computed','dynamic']]);
    assert.deepEqual(graph.receivers({symbolId: 'private'}), {ok: false, code: 'OUT_OF_SCOPE'});
    assert.equal(scans(), 1);
    edited.fire();
    graph.unresolved();
    assert.equal(scans(), 2);
    ids.delete('a');
    ids.add('replacement');
    changed.fire();
    assert.deepEqual(graph.senders(event), {ok: false, code: 'NOT_FOUND'});
    assert.deepEqual(graph.senders({symbolId: 'replacement'}).value, []);
    assert.equal(graph.unresolved().value.length, 6);
    assert.equal(scans(), 3);
    assert.deepEqual(scanProjectMessages(host.project).map(m => [m.name, m.receives.length]), [['Hit',1]]);
    graph.dispose();
});

test('one registration site stays unchanged as live subscriptions change, without exposing handles', () => {
    const {host, registered, changed, edited, scans, active} = setup();
    const graph = createEventGraph(host);
    let notifications = 0;
    const off = graph.onChange(() => notifications++);
    const site = graph.registrations(event).value;
    assert.equal(site.length, 1);
    assert.deepEqual(graph.subscriptions(event).value, []);
    active.push(...['cat','copy'].map(ownerId => ({ownerId, receiverId: ownerId + '-id', handle: 'secret'})));
    registered.fire();
    const both = graph.subscriptions(event).value;
    assert.equal(both.length, 2);
    assert.deepEqual(both[1], {ownerId: 'copy', registrationId: 'copy-id'});
    active.pop();
    registered.fire();
    assert.equal(graph.subscriptions(event).value.length, 1);
    assert.equal(both.length, 2);
    assert.equal(graph.registrations(event).value, site);
    assert.equal(scans(), 1);
    off();
    edited.fire();
    assert.equal(notifications, 2);
    graph.dispose();
    graph.dispose();
    for (const source of [registered,changed,edited]) assert.equal(source.listeners.size, 0);
    assert.deepEqual(graph.registrations(event), unavailable);
    assert.deepEqual(graph.subscriptions(event), unavailable);
});

test('independent availability of scripts, metadata and live registrations', () => {
    const {host} = setup();
    const stripped = {targets: [{...host.project.targets[0], blocks: undefined}]};
    for (const missing of [{metadata: []}, {project: undefined}, {project: stripped}]) {
        const graph = createEventGraph({...host, ...missing});
        assert.deepEqual(graph.senders(event), unavailable);
        assert.deepEqual(graph.unresolved(), unavailable);
        assert.deepEqual(graph.subscriptions(event), {ok: true, value: []});
        graph.dispose();
    }
    const partial = createEventGraph({...host, live: () => ({receivers: host.live().receivers})});
    assert.deepEqual(partial.liveReceivers(event), {ok: true, value: []});
    assert.deepEqual(partial.subscriptions(event), unavailable);
    partial.dispose();
    const graph = createEventGraph({...host, live: undefined});
    assert.equal(graph.registrations(event).value.length, 1);
    assert.deepEqual(graph.liveReceivers(event), unavailable);
    assert.deepEqual(graph.sources(event), unavailable);
    assert.deepEqual(graph.subscriptions(event), unavailable);
    graph.dispose();
});

test('event reporters keep static hats separate from subscriptions and unavailable ports', () => {
    const {host, active} = setup();
    const target = host.project.targets[0];
    const graph = createEventGraph(host);
    const runtime = Object.assign(new EventEmitter(), host.project);
    const ext = createMessageBlocks(runtime, () => true, () => ({
        menu: () => [{text: 'Hit', value: 'a'}, {text: 'Hit (local)', value: 'b'}],
        resolve: symbolId => ({symbolId}), graph
    }));
    const u = {target, thread: {}};
    assert.equal(ext.eventQuery({EVENT: 'a', WHAT: 'hats'}, u), 1);
    assert.equal(ext.eventQuery({EVENT: 'a', WHAT: 'senders'}, u), '["Cat"]');
    assert.equal(ext.eventQuery({EVENT: 'a', WHAT: 'subscriptions'}, u), 0);
    active.push({ownerId: 'copy', receiverId: '1', kind: 'subscription'});
    assert.equal(ext.eventQuery({EVENT: 'a', WHAT: 'subscriptions'}, u), 1);
    assert.equal(ext.unhandledEvents({}, u), '[]');
    host.metadata = host.metadata.filter(info => info.operation !== 'whenAddressed');
    graph.invalidate();
    assert.equal(ext.unhandledEvents({}, u), '["Hit (local)"]');
    host.live = () => undefined;
    assert.equal(ext.eventQuery({EVENT: 'a', WHAT: 'subscriptions'}, u), '');
    assert.equal(ext.lastError({}, u), 'UNAVAILABLE');
    assert.equal(ext.eventQuery({EVENT: 'a', WHAT: 'hats'}, u), 1);
    assert.equal(ext.lastError({}, u), '');
    ext.dispose();
    graph.dispose();
});

test('caller menus, clone permissions and fresh live ports are independent of editing focus', () => {
    const {host, edited, changed} = setup();
    const [owner, clone] = host.project.targets;
    let editing = owner, count = 2;
    let symbols = {
        ...host.symbols,
        resolveFor(value, request) {
            const result = host.symbols.resolveFor(value, request);
            if (result.ok && request.callerTargetId === clone.id && result.value.id === 'b')
                return {ok: false, code: 'OUT_OF_SCOPE'};
            return result;
        },
        menuItems(id, use) {
            assert.equal(use, 'event');
            return ['a','b','private'].map(key => ({text: key, value: key + ':Hit'}));
        }
    };
    const queries = createCallerQueries({...host, editingTarget: () => editing, symbols: () => symbols,
        live: target => {
            assert.equal(target, clone);
            const entries = Array.from({length: count}, (_, i) => ({ownerId: clone.id, receiverId: String(i)}));
            return {subscriptions: () => ({ok: true, value: entries})};
        }});
    const runtime = Object.assign(new EventEmitter(), host.project);
    const ext = createMessageBlocks(runtime, () => false, queries.forTarget);
    const u = {target: clone, thread: {}};
    const read = id => ext.eventQuery({EVENT: id + ':Hit', WHAT: 'subscriptions'}, u);
    assert.deepEqual(ext.eventMenu().map(item => item.text), ['a', 'b']);
    assert.equal(read('b'), '');
    assert.equal(ext.lastError({}, u), 'NOT_FOUND');
    assert.equal(read('a'), 2);
    count = 0;
    assert.equal(read('a'), 0);
    editing = clone;
    assert.deepEqual(ext.eventMenu().map(item => item.text), ['a']);
    assert.equal(queries.forTarget({...clone}), undefined);
    const prior = queries.forTarget();
    changed.fire();
    assert.deepEqual(prior.menu(), []);
    assert.deepEqual(prior.graph.subscriptions(event), unavailable);
    const next = queries.forTarget();
    edited.fire();
    assert.equal(next.resolve('a:Hit'), undefined);
    assert.equal(read('a'), 0);
    const saved = symbols;
    symbols = undefined;
    assert.equal(read('a'), '');
    assert.equal(ext.lastError({}, u), 'UNAVAILABLE');
    assert.equal(changed.listeners.size, 0);
    symbols = saved;
    assert.equal(read('a'), 0);
    queries.dispose();
    queries.dispose();
    ext.dispose();
    assert.equal(changed.listeners.size, 0);
    assert.equal(edited.listeners.size, 0);
    assert.equal(queries.forTarget(owner), undefined);
});
