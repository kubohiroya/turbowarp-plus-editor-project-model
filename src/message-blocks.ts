import {createMessageIndex} from './message-index.ts';
import type {MessageProject, MessageTarget} from './project-messages.ts';
import type {EventGraph} from './project-events.ts';

interface Runtime extends MessageProject {
    on(name: string, listener: (target?: MessageTarget) => void): unknown;
    off(name: string, listener: (target?: MessageTarget) => void): unknown;
}
type Util = {thread: object; target: MessageTarget};
type Args = Record<string, string>;
export interface EventQueries {
    /** A caller-specific view of the event symbols visible to that script. */
    menu(): {text: string; value: string}[];
    resolve(value: unknown): {symbolId: string} | undefined;
    graph: EventGraph;
}

/** The host owns the event graphs and supplies the current caller's view on demand. */
export function createMessageBlocks(runtime: Runtime, japanese: () => boolean,
    events?: (target?: MessageTarget) => EventQueries | undefined) {
    const index = createMessageIndex(runtime);
    let errors = new WeakMap<object, string>();
    const reset = () => { errors = new WeakMap(); index.invalidate(); };
    const originalChanged = (target?: MessageTarget) => { if (target?.isOriginal) index.invalidate(); };
    const listeners = {
        PROJECT_CHANGED: index.invalidate, PROJECT_LOADED: reset, RUNTIME_DISPOSED: reset,
        targetWasCreated: originalChanged, targetWasRemoved: originalChanged
    };
    for (const [name, fn] of Object.entries(listeners)) runtime.on(name, fn);
    const t = (en: string, ja: string) => japanese() ? ja : en;
    const menu = (rows: string[][]) => ({acceptReporters: false,
        items: rows.map(([value, en, ja]) => ({value, text: t(en, ja)}))});
    const block = (opcode: string, en: string, ja: string, args: Record<string, string> = {}, bool = false) => ({
        opcode, text: t(en, ja), blockType: bool ? 'Boolean' : 'reporter',
        arguments: Object.fromEntries(Object.entries(args).map(([key, menu]) => [key, {type: 'string', menu}]))
    });
    const names = (sites: readonly {id: string; name: string; isStage: boolean}[]) =>
        JSON.stringify([...new Map(sites.filter(s => !s.isStage).sort((a, b) => a.name < b.name ? -1 :
            a.name > b.name ? 1 : 0).map(s => [s.id, s.name])).values()]);
    function query(op: string, a: Args, u: Util) {
        const boolean = op === 'hasReceiver' || op === 'targetUses';
        const error = (code: string) => { errors.set(u.thread, code); return boolean ? false : ''; };
        errors.delete(u.thread);
        const graph = index.graph();
        if (!graph) return error('UNAVAILABLE');
        if (op === 'messageGraph') return JSON.stringify(graph);
        if (op === 'unknownCount') return graph.unknownSends.length;
        if (op === 'messageNames') return JSON.stringify(index.all()
            .filter(m => a.STATUS === 'all' || m.status === a.STATUS).map(m => m.name));
        if (op === 'targetUses' || op === 'targetMessages') {
            const owner = a.TARGET === '_stage_' ? graph.targets.find(t => t.isStage) :
                a.TARGET === '_myself_' ? graph.targets.find(t => t.id === u.target.id) ??
                    runtime.targets.find(t => t.isOriginal && t.blocks === u.target.blocks) :
                    graph.targets.find(t => !t.isStage && t.name === a.TARGET);
            if (!owner) return error('NO_TARGET');
            const keys = index.forTarget(owner.id, a.DIRECTION === 'send' ? 'send' : 'receive');
            if (!keys.ok) return error(keys.code);
            if (op === 'targetMessages') {
                const selected = new Set(keys.value);
                return JSON.stringify(index.all().filter(m => selected.has(m.key)).map(m => m.name));
            }
            const item = index.lookup({name: String(a.MESSAGE)});
            return item.ok ? keys.value.includes(item.value.key) : item.code === 'NOT_FOUND' ? false : error(item.code);
        }
        const item = index.lookup({name: String(a.MESSAGE)});
        if (!item.ok) {
            if (item.code !== 'NOT_FOUND') return error(item.code);
            return boolean ? false : op === 'sprites' ? '[]' : 0;
        }
        const {sends, receives} = item.value;
        if (op === 'hasReceiver') return receives.length > 0;
        if (op === 'sprites') return names((a.DIRECTION === 'send' ? sends : receives)
            .map(s => ({id: s.targetId, name: s.targetName, isStage: s.isStage})));
        switch (a.METRIC) {
        case 'hats': return receives.length;
        case 'sends': return sends.length;
        case 'waits': return sends.filter(s => s.wait).length;
        case 'senders': return new Set(sends.map(s => s.targetId)).size;
        default: return new Set(receives.map(s => s.targetId)).size;
        }
    }
    return {
        dispose() {
            reset();
            for (const [name, fn] of Object.entries(listeners)) runtime.off(name, fn);
            index.dispose();
        },
        getInfo() {
            const message = {MESSAGE: 'messages'};
            const target = {TARGET: 'targets', DIRECTION: 'direction'};
            return {
                id: 'kubohiroyamessagequeries', name: t('Message queries', 'メッセージ照会'),
                blocks: [
                    block('hasReceiver', 'has receiver for [MESSAGE]?', '[MESSAGE] を受け取るコードがある', message, true),
                    block('count', '[METRIC] of [MESSAGE]', '[MESSAGE] の [METRIC]', {...message, METRIC: 'metric'}),
                    block('sprites', 'sprites that [DIRECTION] [MESSAGE]', '[MESSAGE] を [DIRECTION] スプライト名一覧',
                        {...message, DIRECTION: 'direction'}),
                    block('targetUses', 'does [TARGET] [DIRECTION] [MESSAGE]?', '[TARGET] に [MESSAGE] を [DIRECTION] コードがある',
                        {...message, ...target}, true),
                    block('targetMessages', 'messages [TARGET] can [DIRECTION]', '[TARGET] が [DIRECTION] メッセージ名一覧', target),
                    block('messageNames', '[STATUS] messages', '[STATUS] メッセージ名一覧', {STATUS: 'status'}),
                    block('unknownCount', 'unresolved send count', '送る名前を特定できない箇所の数'),
                    block('messageGraph', 'message graph JSON', 'メッセージの関係の JSON'),
                    block('eventQuery', '[EVENT] event [WHAT]', 'イベント [EVENT] の [WHAT]', {EVENT: 'events', WHAT: 'what'}),
                    block('unhandledEvents', 'events without a receiver hat', '静的な受信ハットがないイベント名一覧'),
                    block('lastError', 'last message query error', '直前のメッセージ照会のエラー')
                ],
                menus: {
                    messages: {acceptReporters: true, items: 'messages'},
                    targets: {acceptReporters: true, items: 'targets'},
                    events: {acceptReporters: true, items: 'eventMenu'},
                    what: menu([['senders','sending sprites','送信元一覧'], ['receivers','receiving sprites','受信先一覧'],
                        ['hats','receiver hats','受信ハット数'], ['subscriptions','active subscriptions','現在の購読数']]),
                    direction: menu([['send','send','送る'], ['receive','receive','受け取る']]),
                    metric: menu([['receivers','receivers','受信先の数'], ['hats','receiver hats','受信スクリプト数'],
                        ['senders','senders','送信元の数'], ['sends','sends','送信箇所数'], ['waits','waiting sends','送って待つ箇所数']]),
                    status: menu([['all','all','すべての'], ['both','sent and received','送受信する'],
                        ['unused','unused','未使用の'], ['sendOnly','sent only','送信のみの'], ['receiveOnly','received only','受信のみの']])
                }
            };
        },
        messages() {
            const names = Array.from(new Set(index.all().map(m => m.name)));
            return names.length ? names : [' '];
        },
        targets: () => [{text: t('stage','ステージ'), value: '_stage_'}, {text: t('myself','このスプライト'), value: '_myself_'},
            ...(index.graph()?.targets ?? []).filter(t => !t.isStage).map(t => ({text: t.name, value: t.name}))],
        eventMenu() {
            const entries = events?.()?.menu();
            return entries?.length ? entries : [{text: t('no events','イベントなし'), value: ''}];
        },
        unhandledEvents(_: Args, u: Util) {
            errors.delete(u.thread);
            const view = events?.(u.target);
            if (!view) { errors.set(u.thread, 'UNAVAILABLE'); return ''; }
            const missing: string[] = [];
            for (const entry of view.menu()) {
                const ref = view.resolve(entry.value);
                if (!ref) continue;
                const result = view.graph.receivers(ref);
                if (!result.ok) { errors.set(u.thread, result.code); return ''; }
                if (!result.value.length) missing.push(entry.text);
            }
            return JSON.stringify(missing.sort());
        },
        eventQuery(a: Args, u: Util) {
            errors.delete(u.thread);
            const view = events?.(u.target);
            const ref = view?.resolve(a.EVENT);
            if (!view || !ref) { errors.set(u.thread, view ? 'NOT_FOUND' : 'UNAVAILABLE'); return ''; }
            if (a.WHAT === 'subscriptions') {
                const result = view.graph.subscriptions(ref);
                if (result.ok) return result.value.length;
                errors.set(u.thread, result.code);
                return '';
            }
            const result = a.WHAT === 'senders' ? view.graph.senders(ref) : view.graph.receivers(ref);
            if (result.ok) return a.WHAT === 'hats' ? result.value.length : names(result.value.map(site => site.owner));
            errors.set(u.thread, result.code);
            return '';
        },
        lastError: (_: Args, u: Util) => errors.get(u.thread) ?? '',
        hasReceiver: (a: Args, u: Util) => query('hasReceiver', a, u),
        count: (a: Args, u: Util) => query('count', a, u),
        sprites: (a: Args, u: Util) => query('sprites', a, u),
        targetUses: (a: Args, u: Util) => query('targetUses', a, u),
        targetMessages: (a: Args, u: Util) => query('targetMessages', a, u),
        messageNames: (a: Args, u: Util) => query('messageNames', a, u),
        unknownCount: (a: Args, u: Util) => query('unknownCount', a, u),
        messageGraph: (a: Args, u: Util) => query('messageGraph', a, u)
    };
}
