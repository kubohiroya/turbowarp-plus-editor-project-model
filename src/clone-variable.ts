// The Clones extension reads the variables of a clone. Its blocks keep the choice as JSON in the field of a menu,
// not as the variable field of Scratch, so the VM and Blockly do not count them as uses of the variable.
const readers = new Set(['kubohiroyaactors_readVariable', 'kubohiroyaactors_hasVariable']);
const menuOpcode = 'kubohiroyaactors_menu_variables';

type Menu = {opcode: string; fields?: Record<string, {value: unknown} | undefined>};
export type CloneVariable = {variableId: string; ownerId?: string};

export const cloneVariableInput = 'VARIABLE';

/** The choice in a menu of variables. Undefined for other blocks and without a variable. */
export function cloneVariableChoice(menu: Menu | undefined): CloneVariable | undefined {
    const value = menu?.opcode === menuOpcode ? menu.fields?.variables?.value : undefined;
    if (typeof value !== 'string') return;
    try {
        const choice = JSON.parse(value);
        if (typeof choice?.variableId !== 'string' || !choice.variableId) return;
        // Older projects also saved the runtime id of the sprite. Clones then reads only the variable of that sprite.
        if (!Object.hasOwn(choice, 'ownerId')) return {variableId: choice.variableId};
        if (typeof choice.ownerId === 'string') return {variableId: choice.variableId, ownerId: choice.ownerId};
    } catch { /* Not a choice, such as the item of a project without variables. */ }
}

/** The variable that a block of Clones reads, with the block in its variable input. */
export function cloneVariableRead(opcode: string, menu: Menu | undefined) {
    return readers.has(opcode) ? cloneVariableChoice(menu) : undefined;
}

/**
 * Whether the choice can be this variable. Sprites from the same file have the same variable ids, and the clone decides
 * whose variable is read, so one block can use the variable of each of them.
 */
export function isCloneVariable(choice: CloneVariable, owner: {id: string; isStage: boolean; isOriginal: boolean;
    variables: Record<string, {type?: string; isCloud?: boolean}>}) {
    if (owner.isStage || !owner.isOriginal || (choice.ownerId !== undefined && choice.ownerId !== owner.id)) return false;
    const variable = Object.hasOwn(owner.variables, choice.variableId) ? owner.variables[choice.variableId] : undefined;
    return variable !== undefined && (variable.type ?? '') === '' && !variable.isCloud;
}
