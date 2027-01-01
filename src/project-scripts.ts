import type {MessageTarget} from './project-messages.ts';

export function* walkScripts(blocks: MessageTarget['blocks']) {
    for (const rootId of blocks.getScripts()) {
        const root = blocks.getBlock(rootId);
        if (!root) continue;
        const pending = [rootId];
        const seen = new Set<string>();
        while (pending.length) {
            const id = pending.pop();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const block = blocks.getBlock(id);
            if (!block || block.shadow) continue;
            yield {root, block};
            if (block.next) pending.push(block.next);
            for (const input of Object.values(block.inputs ?? {})) {
                // A shadow holds a dropdown or a literal, read by the owning block.
                if (input.block && input.block !== input.shadow) pending.push(input.block);
            }
        }
    }
}
