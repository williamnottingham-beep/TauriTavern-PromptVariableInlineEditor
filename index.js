'use strict';

const EXTENSION_KEY = 'promptVarEditor';
const UI_IDS = {
    bar: 'st_pve_floating_bar',
    toggleBtn: 'st_pve_toggle_btn',
    previewBtn: 'st_pve_preview_toggle_btn',
    panel: 'st_pve_panel',
    body: 'st_pve_body',
    applyBtn: 'st_pve_apply_btn',
    closeBtn: 'st_pve_close_btn',
    status: 'st_pve_status',
    tabVars: 'st_pve_tab_vars',
    tabPreview: 'st_pve_tab_preview',
    expandBtn: 'st_pve_expand_btn',
    findToggleBtn: 'st_pve_find_toggle_btn',
    findBar: 'st_pve_find_bar',
    findInput: 'st_pve_find_input',
    replaceInput: 'st_pve_replace_input',
    findCaseBtn: 'st_pve_find_case_btn',
    findRegexBtn: 'st_pve_find_regex_btn',
    findCount: 'st_pve_find_count',
    findPrevBtn: 'st_pve_find_prev_btn',
    findNextBtn: 'st_pve_find_next_btn',
    replaceOneBtn: 'st_pve_replace_one_btn',
    replaceAllBtn: 'st_pve_replace_all_btn',
    previewOverlay: 'st_pve_preview_overlay',
    previewContent: 'st_pve_preview_content',
    previewStatus: 'st_pve_preview_status',
    previewApplyBtn: 'st_pve_preview_apply_btn',
    previewCopyBtn: 'st_pve_preview_copy_btn',
    previewCloseBtn: 'st_pve_preview_close_btn',
    settingsBlock: 'st_pve_ext_settings',
    forceToggle: 'st_pve_force_show',
};

const EXCLUDED_TEXTAREA_IDS = new Set([
    'send_textarea',
    'description_textarea',
    'personality_textarea',
    'scenario_textarea',
    'firstmessage_textarea',
    'mes_textarea',
    'custom_css',
    'character_note_textarea',
    'world_info_entry_content',
]);

let promptManagerRef = null;
let activeEditorEl = null;
let activeContainer = null;
let currentPromptId = null;
let currentBindings = [];
let currentGroups = [];
let currentVarNames = [];
let activeTab = 'vars'; // 'vars' | 'preview'
let isPreviewOpen = false;
let focusedBindingId = null;
let isFindBarOpen = false;
let findMatchCase = false;
let findUseRegex = false;
let findMatchIndex = 0;
let isSyncingFromPreview = false;
let scanTimer = null;
let lastRenderSignature = '';
let lastPreviewSignature = '';
let lastCheckedEditor = null;
let lastCheckedText = '';

console.log('[PromptVarEditor] Script parsed');

function getContext() {
    return typeof SillyTavern !== 'undefined' && SillyTavern.getContext
        ? SillyTavern.getContext()
        : null;
}

function getSettings() {
    const ctx = getContext();
    if (!ctx) return { expanded: false, maximized: false, forceShow: false };
    if (!ctx.extensionSettings[EXTENSION_KEY]) {
        ctx.extensionSettings[EXTENSION_KEY] = { expanded: false, maximized: false, forceShow: false };
    }
    return ctx.extensionSettings[EXTENSION_KEY];
}

function saveExtensionSettings() {
    getContext()?.saveSettingsDebounced?.();
}

async function getPromptManager() {
    if (promptManagerRef) return promptManagerRef;
    for (const path of ['../../../openai.js', '/scripts/openai.js']) {
        try {
            const mod = await import(path);
            if (mod?.promptManager) {
                promptManagerRef = mod.promptManager;
                return promptManagerRef;
            }
        } catch {
            // Try next path
        }
    }
    return null;
}

function querySelectorAllDeep(selector, root = document) {
    const results = [];
    try {
        results.push(...root.querySelectorAll(selector));
    } catch {
        // Ignore invalid root
    }
    const all = root.querySelectorAll('*');
    for (const el of all) {
        if (el.shadowRoot) {
            results.push(...querySelectorAllDeep(selector, el.shadowRoot));
        }
    }
    return results;
}

function isElementRendered(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 150 && rect.height >= 60;
}

const BLOCK_EDITOR_TAGS = new Set([
    'DIV', 'P', 'LI', 'BLOCKQUOTE', 'PRE',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'TR',
]);

function isBlockEditorNode(node) {
    return node instanceof Element && BLOCK_EDITOR_TAGS.has(node.tagName);
}

function isTrailingPlaceholderBr(parent, brIndex) {
    if (!isBlockEditorNode(parent)) return false;
    const children = parent.childNodes;
    for (let i = brIndex + 1; i < children.length; i++) {
        const sib = children[i];
        if (sib.nodeType === Node.COMMENT_NODE) continue;
        if (sib.nodeType === Node.TEXT_NODE && (sib.nodeValue || '') === '') continue;
        return false;
    }
    return true;
}

function extractContentEditableText(root) {
    function walk(node, isRoot) {
        const children = node.childNodes;
        const parts = [];
        let pendingBlockBreak = false;
        let hasInlineContent = false;

        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (child.nodeType === Node.TEXT_NODE) {
                const val = child.nodeValue || '';
                if (!val) continue;
                if (pendingBlockBreak) {
                    parts.push('\n');
                    pendingBlockBreak = false;
                }
                parts.push(val);
                hasInlineContent = !val.endsWith('\n');
            } else if (child instanceof HTMLBRElement) {
                if (!isRoot && isTrailingPlaceholderBr(node, i)) {
                    continue;
                }
                if (pendingBlockBreak) {
                    parts.push('\n');
                    pendingBlockBreak = false;
                }
                parts.push('\n');
                hasInlineContent = false;
            } else if (isBlockEditorNode(child)) {
                if (pendingBlockBreak || hasInlineContent) {
                    parts.push('\n');
                }
                parts.push(walk(child, false));
                pendingBlockBreak = true;
                hasInlineContent = false;
            } else if (child instanceof Element) {
                if (pendingBlockBreak) {
                    parts.push('\n');
                    pendingBlockBreak = false;
                }
                const txt = walk(child, false);
                parts.push(txt);
                if (txt) {
                    hasInlineContent = !txt.endsWith('\n');
                }
            }
        }

        return parts.join('');
    }

    return walk(root, true);
}

function getEditorValue(el) {
    if (!el) return '';
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        return el.value || '';
    }
    if (el.classList?.contains('cm-content')) {
        const cmDoc = el.cmView?.view?.state?.doc || el.closest?.('.cm-editor')?.cmView?.view?.state?.doc;
        if (typeof cmDoc?.toString === 'function') {
            return cmDoc.toString();
        }
        const cmLines = el.querySelectorAll('.cm-line');
        if (cmLines.length > 0) {
            return Array.from(cmLines, line => line.textContent ?? '').join('\n');
        }
    }
    return extractContentEditableText(el);
}

function setNativeTextareaValue(textarea, value) {
    if (!(textarea instanceof HTMLTextAreaElement)) {
        textarea.textContent = value;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        return;
    }
    const protoSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (protoSetter) {
        protoSetter.call(textarea, value);
    } else {
        textarea.value = value;
    }
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
}

/* ---------------- Macro Scanner ---------------- */

function findBalancedMacros(text, startOffset = 0, endOffset = text.length) {
    const results = [];
    let i = startOffset;

    while (i < endOffset - 1) {
        if (text[i] === '{' && text[i + 1] === '{') {
            const macroStart = i;
            let depth = 1;
            i += 2;

            while (i < endOffset - 1 && depth > 0) {
                if (text[i] === '{' && text[i + 1] === '{') {
                    depth++;
                    i += 2;
                } else if (text[i] === '}' && text[i + 1] === '}') {
                    depth--;
                    i += 2;
                } else {
                    i++;
                }
            }

            if (depth === 0) {
                results.push({
                    start: macroStart,
                    end: i,
                    innerStart: macroStart + 2,
                    innerEnd: i - 2,
                });
            }
        } else {
            i++;
        }
    }

    return results;
}

function getTopLevelColonSeparators(text, innerStart, innerEnd, maxSeparators = 2) {
    const seps = [];
    let depth = 0;
    let i = innerStart;

    while (i < innerEnd - 1) {
        if (text[i] === '{' && text[i + 1] === '{') {
            depth++;
            i += 2;
        } else if (text[i] === '}' && text[i + 1] === '}') {
            depth = Math.max(0, depth - 1);
            i += 2;
        } else if (depth === 0 && text[i] === ':' && text[i + 1] === ':') {
            seps.push(i);
            if (seps.length >= maxSeparators) break;
            i += 2;
        } else {
            i++;
        }
    }

    return seps;
}

function extractGetVarNames(text) {
    if (!text) return [];
    const seen = new Set();
    const ordered = [];

    function addVarName(name) {
        const clean = (name || '').trim();
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            ordered.push(clean);
        }
    }

    function walk(start, end) {
        const macros = findBalancedMacros(text, start, end);
        for (const m of macros) {
            const seps = getTopLevelColonSeparators(text, m.innerStart, m.innerEnd, 1);
            let matched = false;

            if (seps.length >= 1) {
                const macroName = text.slice(m.innerStart, seps[0]).trim().toLowerCase();
                if (macroName === 'getvar') {
                    const rawArg = text.slice(seps[0] + 2, m.innerEnd).trim();
                    if (rawArg.includes('{{')) {
                        walk(seps[0] + 2, m.innerEnd);
                    } else {
                        addVarName(rawArg);
                    }
                    matched = true;
                }
            } else {
                const inner = text.slice(m.innerStart, m.innerEnd);
                const legacyMatch = inner.match(/^\s*getvar(?:\s*:\s*|\s+)(.+?)\s*$/is);
                if (legacyMatch) {
                    const rawArg = legacyMatch[1].trim();
                    if (rawArg.includes('{{')) {
                        walk(m.innerStart, m.innerEnd);
                    } else {
                        addVarName(rawArg);
                    }
                    matched = true;
                } else {
                    const shortMatch = inner.trim().match(/^\.([A-Za-z0-9_-]+)$/);
                    if (shortMatch) {
                        addVarName(shortMatch[1]);
                        matched = true;
                    }
                }
            }

            if (!matched) {
                walk(m.innerStart, m.innerEnd);
            }
        }
    }

    walk(0, text.length);
    return ordered;
}

function extractVarAssignments(text, targetVarSet) {
    if (!text || targetVarSet.size === 0) return [];
    const found = [];

    function walk(start, end) {
        const macros = findBalancedMacros(text, start, end);
        for (const m of macros) {
            const seps = getTopLevelColonSeparators(text, m.innerStart, m.innerEnd, 2);
            if (seps.length >= 2) {
                const macroName = text.slice(m.innerStart, seps[0]).trim().toLowerCase();
                if (macroName === 'setvar' || macroName === 'addvar') {
                    const varName = text.slice(seps[0] + 2, seps[1]).trim();
                    if (targetVarSet.has(varName)) {
                        const valueStart = seps[1] + 2;
                        const valueEnd = m.innerEnd;
                        found.push({
                            varName,
                            macroType: macroName,
                            valueStart,
                            valueEnd,
                            value: text.slice(valueStart, valueEnd),
                        });
                        continue;
                    }
                }
            }
            walk(m.innerStart, m.innerEnd);
        }
    }

    walk(0, text.length);
    return found;
}

/* ---------------- Prompt Editor Detection ---------------- */

function findVisiblePromptEditor() {
    const ctx = getContext();
    const prompts = ctx?.chatCompletionSettings?.prompts || [];
    const promptNames = new Set(prompts.map(p => (p?.name || '').trim()).filter(Boolean));
    const promptContents = new Set(prompts.map(p => p?.content).filter(Boolean));

    const vanilla = document.getElementById('completion_prompt_manager_popup_entry_form_prompt');
    if (vanilla && isElementRendered(vanilla)) {
        const container = vanilla.closest('#completion_prompt_manager_popup, form') || vanilla.parentElement;
        return { editorEl: vanilla, container };
    }

    const candidates = [
        ...querySelectorAllDeep('textarea'),
        ...querySelectorAllDeep('[contenteditable="true"]'),
    ];

    let best = null;

    for (const el of candidates) {
        if (EXCLUDED_TEXTAREA_IDS.has(el.id)) continue;
        if (el.closest(`#${UI_IDS.panel}`)) continue;
        if (!isElementRendered(el)) continue;

        let score = 0;
        const val = getEditorValue(el);

        if (promptContents.has(val)) score += 45;
        if (/\{\{\s*(?:getvar|setvar|addvar)\s*::/i.test(val)) score += 40;
        if (el instanceof HTMLTextAreaElement) score += 5;

        let container = el.parentElement;
        let matchedContainer = el.parentElement;
        for (let step = 0; step < 7 && container && container !== document.body; step++) {
            const text = container.textContent || '';
            const hasRole = /\bRole\b/.test(text);
            const hasPosition = /\bPosition\b/.test(text);
            const hasTriggers = /\bTriggers\b/.test(text);
            const hasFieldsJson = /Fields\s*\(JSON\)/i.test(text);
            const hasPromptHint = /The prompt to be sent/i.test(text);

            if ((hasRole && hasPosition) || hasTriggers || hasFieldsJson || hasPromptHint) {
                score += 40;
                matchedContainer = container;
                break;
            }

            const inputs = container.querySelectorAll('input');
            for (const inp of inputs) {
                if (promptNames.has((inp.value || '').trim())) {
                    score += 35;
                    matchedContainer = container;
                    break;
                }
            }
            if (score >= 70) break;
            container = container.parentElement;
        }

        if (score >= 40 && (!best || score > best.score)) {
            best = { editorEl: el, container: matchedContainer, score };
        }
    }

    return best ? { editorEl: best.editorEl, container: best.container } : null;
}

function findPromptIdForEditor(editorEl, container) {
    const ctx = getContext();
    const prompts = ctx?.chatCompletionSettings?.prompts || [];
    if (!prompts.length) return null;

    if (editorEl?.id === 'completion_prompt_manager_popup_entry_form_prompt') {
        const saveBtn = document.getElementById('completion_prompt_manager_popup_entry_form_save');
        if (saveBtn?.dataset?.pmPrompt) return saveBtn.dataset.pmPrompt;
    }

    const val = getEditorValue(editorEl);
    let scope = container || editorEl?.parentElement;
    for (let i = 0; i < 6 && scope && scope !== document.body; i++) {
        const inputs = scope.querySelectorAll('input');
        for (const inp of inputs) {
            const nameVal = (inp.value || '').trim();
            if (!nameVal) continue;
            const matches = prompts.filter(p => (p?.name || '').trim() === nameVal);
            if (matches.length === 1) return matches[0].identifier;
            if (matches.length > 1) {
                const exact = matches.find(p => p.content === val);
                return (exact || matches[0]).identifier;
            }
        }
        scope = scope.parentElement;
    }

    const contentMatch = prompts.find(p => p?.content && p.content === val);
    return contentMatch ? contentMatch.identifier : null;
}

async function getOrderedPrompts() {
    const ctx = getContext();
    const settings = ctx?.chatCompletionSettings;
    const pm = await getPromptManager();

    const prompts = settings?.prompts ?? pm?.serviceSettings?.prompts ?? [];
    let order = [];

    if (pm && typeof pm.getPromptOrderForCharacter === 'function') {
        const activeChar = pm.activeCharacter ?? { id: pm.configuration?.promptOrder?.dummyId ?? 100001 };
        order = pm.getPromptOrderForCharacter(activeChar) || [];
    }

    if (!order.length && Array.isArray(settings?.prompt_order)) {
        const dummyId = pm?.configuration?.promptOrder?.dummyId ?? 100001;
        const entry =
            settings.prompt_order.find(o => o.character_id === dummyId) ||
            settings.prompt_order.find(o => o.character_id === 100001) ||
            settings.prompt_order.find(o => o.character_id === 100000) ||
            settings.prompt_order[0];
        order = entry?.order || [];
    }

    const byId = new Map(prompts.map(p => [p.identifier, p]));

    if (order.length) {
        return order
            .map(item => ({
                identifier: item.identifier,
                enabled: Boolean(item.enabled),
                prompt: byId.get(item.identifier) || null,
            }))
            .filter(item => item.prompt !== null);
    }

    return prompts.map(p => ({
        identifier: p.identifier,
        enabled: true,
        prompt: p,
    }));
}

async function resolveBindings(promptId, currentText) {
    const rootVars = extractGetVarNames(currentText);
    if (rootVars.length === 0) {
        return { varNames: [], groups: [] };
    }

    const orderedPrompts = await getOrderedPrompts();
    const currentIndex = promptId ? orderedPrompts.findIndex(item => item.identifier === promptId) : -1;
    const upstreamPrompts = currentIndex >= 0 ? orderedPrompts.slice(0, currentIndex) : orderedPrompts;

    const rootSet = new Set(rootVars);
    const discoveredSet = new Set(rootVars);
    const orderedVars = [...rootVars];
    const defsByVar = new Map(rootVars.map(name => [name, []]));
    const parentVarsByChild = new Map();

    let pendingVars = new Set(rootVars);

    while (pendingVars.size > 0) {
        const nextPending = new Set();

        const collectAssignments = (content, makeDef) => {
            if (!content) return;
            const assignments = extractVarAssignments(content, pendingVars);
            assignments.forEach((a, idx) => {
                defsByVar.get(a.varName)?.push(makeDef(a, idx));

                const nestedVars = extractGetVarNames(a.value);
                for (const nested of nestedVars) {
                    if (nested !== a.varName) {
                        if (!parentVarsByChild.has(nested)) {
                            parentVarsByChild.set(nested, new Set());
                        }
                        parentVarsByChild.get(nested).add(a.varName);
                    }
                    if (!discoveredSet.has(nested)) {
                        discoveredSet.add(nested);
                        orderedVars.push(nested);
                        defsByVar.set(nested, []);
                        nextPending.add(nested);
                    }
                }
            });
        };

        for (const item of upstreamPrompts) {
            collectAssignments(item.prompt?.content, (a, idx) => ({
                id: `${item.identifier}::${idx}::${a.valueStart}`,
                varName: a.varName,
                macroType: a.macroType,
                sourcePromptId: item.identifier,
                sourcePromptName: item.prompt.name || item.identifier,
                sourceEnabled: item.enabled,
                isCurrentPrompt: false,
                valueStart: a.valueStart,
                valueEnd: a.valueEnd,
                originalValue: a.value,
                editedValue: a.value,
            }));
        }

        if (currentText) {
            collectAssignments(currentText, (a, idx) => ({
                id: `__current__::${idx}::${a.valueStart}`,
                varName: a.varName,
                macroType: a.macroType,
                sourcePromptId: promptId || '__current__',
                sourcePromptName: 'Current Prompt (inline)',
                sourceEnabled: true,
                isCurrentPrompt: true,
                valueStart: a.valueStart,
                valueEnd: a.valueEnd,
                originalValue: a.value,
                editedValue: a.value,
            }));
        }

        pendingVars = nextPending;
    }

    for (const list of defsByVar.values()) {
        let lastSetvarIdx = -1;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].sourceEnabled && list[i].macroType === 'setvar') {
                lastSetvarIdx = i;
                break;
            }
        }
        if (lastSetvarIdx > 0) {
            for (let i = 0; i < lastSetvarIdx; i++) {
                list[i].overwritten = true;
            }
        }
    }

    return {
        varNames: orderedVars,
        groups: orderedVars.map(varName => ({
            varName,
            isNested: !rootSet.has(varName),
            referencedBy: Array.from(parentVarsByChild.get(varName) || []),
            definitions: defsByVar.get(varName) || [],
        })),
    };
}

function replaceSelfVarRefs(text, varName, prevValue) {
    if (!text || prevValue === undefined || !text.includes('{{')) return text;
    const macros = findBalancedMacros(text, 0, text.length);
    if (macros.length === 0) return text;

    let out = '';
    let cursor = 0;

    for (const m of macros) {
        out += text.slice(cursor, m.start);
        const seps = getTopLevelColonSeparators(text, m.innerStart, m.innerEnd, 1);
        let refName = null;

        if (seps.length >= 1) {
            if (text.slice(m.innerStart, seps[0]).trim().toLowerCase() === 'getvar') {
                refName = text.slice(seps[0] + 2, m.innerEnd).trim();
            }
        } else {
            const inner = text.slice(m.innerStart, m.innerEnd);
            const legacy = inner.match(/^\s*getvar(?:\s*:\s*|\s+)(.+?)\s*$/is);
            if (legacy) {
                refName = legacy[1].trim();
            } else {
                const shortMatch = inner.trim().match(/^\.([A-Za-z0-9_-]+)$/);
                if (shortMatch) refName = shortMatch[1];
            }
        }

        if (refName === varName) {
            out += prevValue;
        } else {
            out += `{{${replaceSelfVarRefs(text.slice(m.innerStart, m.innerEnd), varName, prevValue)}}}`;
        }
        cursor = m.end;
    }

    out += text.slice(cursor);
    return out;
}

function buildResolvedMap(groups) {
    const resolvedMap = new Map();
    for (const group of groups) {
        let acc = undefined;
        for (const def of group.definitions) {
            if (!def.sourceEnabled) continue;
            const val = def.editedValue ?? '';
            if (def.macroType === 'setvar') {
                acc = replaceSelfVarRefs(val, group.varName, acc);
            } else if (def.macroType === 'addvar') {
                if (acc === undefined) {
                    acc = val;
                } else if (acc.trim() !== '' && val.trim() !== '' && !Number.isNaN(Number(acc)) && !Number.isNaN(Number(val))) {
                    acc = String(Number(acc) + Number(val));
                } else {
                    acc = `${acc}${val}`;
                }
            }
        }
        if (acc !== undefined) {
            resolvedMap.set(group.varName, acc);
        }
    }
    return resolvedMap;
}

const PVE_STRIP_TOKEN = '\uE000PVE_STRIP\uE001';
const PVE_MARK_START = '\uE000PVE_M:';
const PVE_MARK_MID = '\uE001';
const PVE_MARK_END = '\uE000PVE_E\uE001';
const PVE_LINE_START = '\uE003';
const PVE_LINE_END = '\uE002';

function stripStandaloneMacroLines(text) {
    return text
        .replace(/(?:^|(?<=\n))[ \t]*(?:\uE000PVE_STRIP\uE001[ \t]*)+\n/g, '')
        .replace(/\n[ \t]*(?:\uE000PVE_STRIP\uE001[ \t]*)+$/g, '')
        .replace(/\uE000PVE_STRIP\uE001/g, '');
}

function getMacroTagInfo(inner) {
    const trimmed = inner.trim();
    if (!trimmed) return { name: '', isClosing: false, isComment: false, openMulti: false };
    if (trimmed === '///') return { name: '//', isClosing: true, isComment: true, openMulti: false };
    if (trimmed.startsWith('//')) return { name: '//', isClosing: false, isComment: true, openMulti: trimmed === '//' };
    let rest = trimmed;
    let isClosing = false;
    while (rest.length > 0 && '/#!?>~'.includes(rest[0])) {
        if (rest[0] === '/') isClosing = true;
        rest = rest.slice(1).trimStart();
    }
    const m = rest.match(/^([^\s:]+)/);
    return { name: m ? m[1].toLowerCase() : '', isClosing, isComment: false, openMulti: false };
}

function markDroppableMacroLines(text, markers = []) {
    if (!text) return '';
    const tokens = [];
    const macros = findBalancedMacros(text, 0, text.length);
    for (const m of macros) {
        const inner = text.slice(m.innerStart, m.innerEnd);
        tokens.push({ kind: 'macro', start: m.start, end: m.end, ...getMacroTagInfo(inner) });
    }
    const markRe = /\uE000PVE_M:(\d+)\uE001([\s\S]*?)\uE000PVE_E\uE001/g;
    let mm;
    while ((mm = markRe.exec(text)) !== null) {
        const idx = Number.parseInt(mm[1], 10);
        const info = markers[idx];
        tokens.push({ kind: 'pve', start: mm.index, end: markRe.lastIndex, isUnresolved: info?.type === 'unresolved' });
    }
    tokens.sort((a, b) => a.start - b.start);
    if (tokens.length === 0) return text;

    const openerIndices = new Set();
    const closerIndices = new Set();
    const openStack = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.kind !== 'macro') continue;
        if (t.isClosing) {
            for (let j = openStack.length - 1; j >= 0; j--) {
                if (openStack[j].name === t.name) {
                    openerIndices.add(openStack[j].idx);
                    closerIndices.add(i);
                    openStack.length = j;
                    break;
                }
            }
        } else if (t.name && t.name !== 'else' && (!t.isComment || t.openMulti)) {
            openStack.push({ idx: i, name: t.name });
        }
    }

    const lines = text.split('\n');
    let offset = 0;
    let tokIdx = 0;
    let scopeDepth = 0;
    let pendingStart = false;
    const outLines = [];

    for (let li = 0; li < lines.length; li++) {
        let line = lines[li];
        const lineStart = offset;
        const lineEnd = offset + line.length;
        offset = lineEnd + 1;

        while (tokIdx < tokens.length && tokens[tokIdx].end <= lineStart) {
            tokIdx++;
        }

        let cursor = lineStart;
        let hasPlainText = false;
        let hasEligible = false;
        let hasSkip = false;
        const startedAtZero = scopeDepth === 0 && !pendingStart;

        let k = tokIdx;
        while (k < tokens.length && tokens[k].start <= lineEnd) {
            const t = tokens[k];
            const insideSpan = scopeDepth > 0 || pendingStart || (t.start < lineStart && t.end > lineStart);
            if (t.start > cursor && !insideSpan) {
                const gap = text.slice(cursor, Math.min(t.start, lineEnd));
                if (/[^ \t]/.test(gap)) hasPlainText = true;
            }

            if (t.kind === 'macro') {
                if (t.name === 'trim' || t.name === 'newline' || t.name === 'space') {
                    hasSkip = true;
                }
                if (openerIndices.has(k) && t.start >= lineStart && t.start <= lineEnd) {
                    scopeDepth++;
                }
                if (closerIndices.has(k) && t.end >= lineStart && t.end <= lineEnd) {
                    scopeDepth = Math.max(0, scopeDepth - 1);
                }
                hasEligible = true;
            } else if (t.kind === 'pve') {
                if (t.isUnresolved) {
                    hasSkip = true;
                } else {
                    hasEligible = true;
                }
            }

            if (t.start >= lineStart && t.end > lineEnd) {
                pendingStart = true;
            } else if (pendingStart && t.start < lineStart && t.end <= lineEnd) {
                pendingStart = false;
            }

            cursor = Math.max(cursor, Math.min(t.end, lineEnd));
            k++;
        }

        if (cursor < lineEnd && scopeDepth === 0 && !pendingStart) {
            const tail = text.slice(cursor, lineEnd);
            if (/[^ \t]/.test(tail)) hasPlainText = true;
        }

        const endedAtZero = scopeDepth === 0 && !pendingStart;
        const addStart = startedAtZero && hasEligible && !hasPlainText && !hasSkip;
        const addEnd = endedAtZero && hasEligible && !hasPlainText && !hasSkip;

        if (addStart) line = PVE_LINE_START + line;
        if (addEnd) line = line + PVE_LINE_END;
        outLines.push(line);
    }

    return outLines.join('\n');
}

function cleanupDroppedMacroLines(text) {
    return text
        .replace(/(?:^|(?<=\n))[ \t]*\uE003[ \t]*(?:\uE000PVE_M:\d+\uE001[ \t]*\uE000PVE_E\uE001[ \t]*)*\uE002\n/g, '')
        .replace(/\n[ \t]*\uE003[ \t]*(?:\uE000PVE_M:\d+\uE001[ \t]*\uE000PVE_E\uE001[ \t]*)*\uE002$/g, '')
        .replace(/[\uE002\uE003]/g, '');
}

function evaluateBuiltInMacrosFallback(text, evaluatedMap, ctx) {
    if (!text) return '';
    let out = text;
    const globalVars = ctx?.extensionSettings?.variables?.global || {};

    for (let pass = 0; pass < 4; pass++) {
        const prev = out;
        const macros = findBalancedMacros(out, 0, out.length);
        if (macros.length === 0) break;

        let next = '';
        let cursor = 0;

        for (const m of macros) {
            next += out.slice(cursor, m.start);
            const rawInner = out.slice(m.innerStart, m.innerEnd);
            const trimmedInner = rawInner.trim();

            if (/^\/\//.test(trimmedInner)) {
                cursor = m.end;
                continue;
            }

            const seps = getTopLevelColonSeparators(out, m.innerStart, m.innerEnd, 2);
            const name = (seps.length >= 1 ? out.slice(m.innerStart, seps[0]) : trimmedInner).trim().toLowerCase();

            if (name === 'noop') {
                cursor = m.end;
                continue;
            }
            if (name === 'newline') {
                const countArg = seps.length >= 1 ? Number.parseInt(out.slice(seps[0] + 2, m.innerEnd).trim(), 10) : 1;
                next += '\n'.repeat(Number.isFinite(countArg) && countArg > 0 ? Math.min(countArg, 50) : 1);
                cursor = m.end;
                continue;
            }
            if (name === 'space') {
                const countArg = seps.length >= 1 ? Number.parseInt(out.slice(seps[0] + 2, m.innerEnd).trim(), 10) : 1;
                next += ' '.repeat(Number.isFinite(countArg) && countArg > 0 ? Math.min(countArg, 100) : 1);
                cursor = m.end;
                continue;
            }
            if (name === 'user') {
                next += ctx?.name1 ?? 'User';
                cursor = m.end;
                continue;
            }
            if (name === 'char') {
                next += ctx?.name2 ?? '';
                cursor = m.end;
                continue;
            }
            if (name === 'getglobalvar' && seps.length >= 1) {
                const gName = out.slice(seps[0] + 2, m.innerEnd).trim();
                next += globalVars[gName] ?? '';
                cursor = m.end;
                continue;
            }
            if (trimmedInner.startsWith('.') && evaluatedMap) {
                const shortName = trimmedInner.slice(1).trim();
                if (evaluatedMap.has(shortName)) {
                    next += evaluatedMap.get(shortName);
                    cursor = m.end;
                    continue;
                }
            }

            next += out.slice(m.start, m.end);
            cursor = m.end;
        }

        next += out.slice(cursor);
        out = next;
        if (out === prev) break;
    }

    out = out.replace(/\n*\{\{\s*trim\s*\}\}\n*/gi, '');
    if (ctx?.name1) out = out.replace(/<USER>/gi, ctx.name1);
    if (ctx?.name2) out = out.replace(/<BOT>/gi, ctx.name2);
    return out;
}

function evaluateSillyTavernMacros(text, evaluatedMap, ctx = getContext()) {
    if (!text) return '';
    const normalized = text.replace(/\r\n?/g, '\n');

    if (typeof ctx?.substituteParams === 'function') {
        const hasChatMeta = Boolean(ctx.chatMetadata && typeof ctx.chatMetadata === 'object');
        const hadVarsProp = hasChatMeta && Object.prototype.hasOwnProperty.call(ctx.chatMetadata, 'variables');
        const prevVars = hasChatMeta && ctx.chatMetadata.variables && typeof ctx.chatMetadata.variables === 'object'
            ? { ...ctx.chatMetadata.variables }
            : undefined;

        try {
            if (hasChatMeta) {
                const tempVars = prevVars ? { ...prevVars } : {};
                if (evaluatedMap) {
                    for (const [k, v] of evaluatedMap.entries()) {
                        tempVars[k] = v;
                    }
                }
                ctx.chatMetadata.variables = tempVars;
            }
            const substituted = ctx.substituteParams(normalized);
            if (typeof substituted === 'string') {
                return substituted.replace(/\r\n?/g, '\n');
            }
        } catch (err) {
            console.warn('[PromptVarEditor] substituteParams failed; using fallback macro evaluator', err);
        } finally {
            if (hasChatMeta) {
                if (hadVarsProp) {
                    ctx.chatMetadata.variables = prevVars;
                } else {
                    delete ctx.chatMetadata.variables;
                }
            }
        }
    }

    return evaluateBuiltInMacrosFallback(normalized, evaluatedMap, ctx);
}

function extractGetVarMacroArg(text, m) {
    const seps = getTopLevelColonSeparators(text, m.innerStart, m.innerEnd, 2);
    const macroName = seps.length >= 1 ? text.slice(m.innerStart, seps[0]).trim().toLowerCase() : '';

    if (macroName === 'setvar' || macroName === 'addvar') {
        return { kind: 'assignment', varName: null };
    }
    if (macroName === 'getvar' && seps.length >= 1) {
        return { kind: 'getvar', varName: text.slice(seps[0] + 2, m.innerEnd).trim() };
    }
    const inner = text.slice(m.innerStart, m.innerEnd);
    const legacy = inner.match(/^\s*getvar(?:\s*:\s*|\s+)(.+?)\s*$/is);
    if (legacy) {
        return { kind: 'getvar', varName: legacy[1].trim() };
    }
    const shortMatch = inner.trim().match(/^\.([A-Za-z0-9_-]+)$/);
    if (shortMatch) {
        return { kind: 'getvar', varName: shortMatch[1] };
    }
    return { kind: 'other', varName: null };
}

function buildEvaluatedVarMap(rawMap, ctx) {
    const evaluatedMap = new Map();
    const visiting = new Set();

    function resolveRawVarsOnly(text, depth = 0) {
        if (!text || depth > 8) return text;
        const normalized = text.replace(/\r\n?/g, '\n');
        const macros = findBalancedMacros(normalized, 0, normalized.length);
        if (macros.length === 0) return normalized;

        let out = '';
        let cursor = 0;

        for (const m of macros) {
            out += normalized.slice(cursor, m.start);
            const parsed = extractGetVarMacroArg(normalized, m);

            if (parsed.kind === 'assignment') {
                out += PVE_STRIP_TOKEN;
                cursor = m.end;
                continue;
            }

            let varName = parsed.kind === 'getvar' ? parsed.varName : null;
            if (varName !== null && varName.includes('{{')) {
                varName = resolveRawVarsOnly(varName, depth + 1).trim();
            }

            if (varName !== null && rawMap.has(varName)) {
                out += getEvaluated(varName);
            } else {
                const innerResolved = resolveRawVarsOnly(normalized.slice(m.innerStart, m.innerEnd), depth + 1);
                out += `{{${innerResolved}}}`;
            }
            cursor = m.end;
        }

        out += normalized.slice(cursor);
        return stripStandaloneMacroLines(out);
    }

    function getEvaluated(varName) {
        if (evaluatedMap.has(varName)) return evaluatedMap.get(varName);
        if (!rawMap.has(varName)) return undefined;
        if (visiting.has(varName)) return rawMap.get(varName);

        visiting.add(varName);
        const expanded = markDroppableMacroLines(resolveRawVarsOnly(rawMap.get(varName), 0));
        let evaluated = cleanupDroppedMacroLines(evaluateSillyTavernMacros(expanded, evaluatedMap, ctx));
        if (/\{\{\s*(?:getvar\b|\.)/i.test(evaluated)) {
            const secondPass = resolveRawVarsOnly(evaluated, 1);
            if (secondPass !== evaluated) {
                evaluated = cleanupDroppedMacroLines(
                    evaluateSillyTavernMacros(markDroppableMacroLines(secondPass), evaluatedMap, ctx),
                );
            }
        }
        visiting.delete(varName);
        evaluatedMap.set(varName, evaluated);
        return evaluated;
    }

    for (const varName of rawMap.keys()) {
        getEvaluated(varName);
    }

    return evaluatedMap;
}

function resolveTextString(text, resolvedMap, depth = 0) {
    if (!text || depth > 8) return text;
    const normalized = text.replace(/\r\n?/g, '\n');
    const macros = findBalancedMacros(normalized, 0, normalized.length);
    if (macros.length === 0) return normalized;

    let out = '';
    let cursor = 0;

    for (const m of macros) {
        out += normalized.slice(cursor, m.start);
        const parsed = extractGetVarMacroArg(normalized, m);

        if (parsed.kind === 'assignment') {
            out += PVE_STRIP_TOKEN;
            cursor = m.end;
            continue;
        }

        let varName = parsed.kind === 'getvar' ? parsed.varName : null;
        if (varName !== null && varName.includes('{{')) {
            varName = resolveTextString(varName, resolvedMap, depth + 1).trim();
        }

        if (varName !== null && resolvedMap.has(varName)) {
            out += resolveTextString(resolvedMap.get(varName), resolvedMap, depth + 1);
        } else {
            const innerResolved = resolveTextString(normalized.slice(m.innerStart, m.innerEnd), resolvedMap, depth + 1);
            out += `{{${innerResolved}}}`;
        }
        cursor = m.end;
    }

    out += normalized.slice(cursor);
    return stripStandaloneMacroLines(out);
}

function buildResolvedPreviewParts(rawText, groups) {
    if (!rawText) return { text: '', parts: [] };
    const ctx = getContext();
    const rawMap = buildResolvedMap(groups);
    const evaluatedMap = buildEvaluatedVarMap(rawMap, ctx);
    const normalized = rawText.replace(/\r\n?/g, '\n');
    const macros = findBalancedMacros(normalized, 0, normalized.length);

    const markers = [];
    let prepared = '';
    let cursor = 0;

    for (const m of macros) {
        prepared += normalized.slice(cursor, m.start);
        const parsed = extractGetVarMacroArg(normalized, m);

        if (parsed.kind === 'assignment') {
            prepared += PVE_STRIP_TOKEN;
            cursor = m.end;
            continue;
        }

        let varName = parsed.kind === 'getvar' ? parsed.varName : null;
        if (varName !== null && varName.includes('{{')) {
            varName = resolveTextString(varName, evaluatedMap, 1).trim();
        }

        if (varName !== null) {
            const idx = markers.length;
            if (evaluatedMap.has(varName)) {
                const resolvedVal = evaluatedMap.get(varName);
                markers.push({ type: 'resolved', varName, rawTag: normalized.slice(m.start, m.end) });
                prepared += `${PVE_MARK_START}${idx}${PVE_MARK_MID}${resolvedVal}${PVE_MARK_END}`;
            } else {
                const rawTag = normalized.slice(m.start, m.end);
                markers.push({ type: 'unresolved', varName, rawTag });
                prepared += `${PVE_MARK_START}${idx}${PVE_MARK_MID}${PVE_MARK_END}`;
            }
        } else {
            const innerResolved = resolveTextString(normalized.slice(m.innerStart, m.innerEnd), evaluatedMap, 1);
            prepared += `{{${innerResolved}}}`;
        }

        cursor = m.end;
    }

    prepared += normalized.slice(cursor);
    prepared = markDroppableMacroLines(stripStandaloneMacroLines(prepared), markers);

    const evaluatedText = cleanupDroppedMacroLines(evaluateSillyTavernMacros(prepared, evaluatedMap, ctx));

    const parts = [];
    let plainText = '';
    const markerRegex = /\uE000PVE_M:(\d+)\uE001([\s\S]*?)\uE000PVE_E\uE001/g;
    let lastIdx = 0;
    let match;

    while ((match = markerRegex.exec(evaluatedText)) !== null) {
        if (match.index > lastIdx) {
            const textChunk = evaluatedText.slice(lastIdx, match.index);
            parts.push({ type: 'text', value: textChunk });
            plainText += textChunk;
        }

        const markerIdx = Number.parseInt(match[1], 10);
        const info = markers[markerIdx];
        if (info?.type === 'resolved') {
            parts.push({ type: 'resolved', varName: info.varName, value: match[2] });
            plainText += match[2];
        } else if (info?.type === 'unresolved') {
            parts.push({ type: 'unresolved', varName: info.varName, value: info.rawTag });
            plainText += info.rawTag;
        }

        lastIdx = markerRegex.lastIndex;
    }

    if (lastIdx < evaluatedText.length) {
        const tail = evaluatedText.slice(lastIdx);
        parts.push({ type: 'text', value: tail });
        plainText += tail;
    }

    return { text: plainText, parts };
}

function buildResolvedPreviewText(rawText, groups) {
    return buildResolvedPreviewParts(rawText, groups).text;
}

function getEffectiveVarSource(varName, groups) {
    const group = groups.find(g => g.varName === varName);
    if (!group) return { kind: 'unresolved' };
    const enabledDefs = group.definitions.filter(d => d.sourceEnabled);
    if (enabledDefs.length === 0) return { kind: 'unresolved' };

    let lastSetvarIdx = -1;
    for (let i = enabledDefs.length - 1; i >= 0; i--) {
        if (enabledDefs[i].macroType === 'setvar') {
            lastSetvarIdx = i;
            break;
        }
    }

    const contribs = lastSetvarIdx >= 0 ? enabledDefs.slice(lastSetvarIdx) : enabledDefs;
    if (contribs.length > 1) {
        let acc = contribs[0].macroType === 'setvar' ? (contribs[0].editedValue ?? '') : (contribs[0].editedValue ?? '');
        let usedNumericAdd = false;
        for (let i = 1; i < contribs.length; i++) {
            const val = contribs[i].editedValue ?? '';
            if (acc.trim() !== '' && val.trim() !== '' && !Number.isNaN(Number(acc)) && !Number.isNaN(Number(val))) {
                acc = String(Number(acc) + Number(val));
                usedNumericAdd = true;
            } else {
                acc = `${acc}${val}`;
            }
        }
        if (usedNumericAdd) {
            return { kind: 'computed', value: acc };
        }
    }

    return { kind: 'defs', defs: contribs };
}

function buildEditablePreviewItems(rawText, groups) {
    if (!rawText) return { items: [], promptChunks: [] };

    const ctx = getContext();
    const rawMap = buildResolvedMap(groups);
    const evaluatedMap = buildEvaluatedVarMap(rawMap, ctx);

    function expandTemplate(text, owner, visitingVars = new Set()) {
        const normalized = (text || '').replace(/\r\n?/g, '\n');
        const macros = findBalancedMacros(normalized, 0, normalized.length);

        const tagInfos = macros.map(m => getMacroTagInfo(normalized.slice(m.innerStart, m.innerEnd)));
        const openerToCloser = new Map();
        const openStack = [];
        for (let i = 0; i < macros.length; i++) {
            const info = tagInfos[i];
            if (info.isClosing) {
                for (let j = openStack.length - 1; j >= 0; j--) {
                    if (openStack[j].name === info.name) {
                        openerToCloser.set(openStack[j].idx, i);
                        openStack.length = j;
                        break;
                    }
                }
            } else if (info.name && info.name !== 'else' && (!info.isComment || info.openMulti)) {
                openStack.push({ idx: i, name: info.name });
            }
        }

        const ownerChunks = [];
        const rawEntries = [];
        let cursor = 0;

        const pushTextGap = (gapStart, gapEnd) => {
            const gap = normalized.slice(gapStart, gapEnd);
            const chunk = {
                kind: 'text',
                origStart: gapStart,
                origEnd: gapEnd,
                leadingTrimmed: '',
                editableText: gap,
            };
            ownerChunks.push(chunk);
            rawEntries.push({
                type: 'editable',
                owner,
                ownerChunks,
                chunk,
                varName: owner.type === 'def' ? owner.def.varName : null,
            });
        };

        for (let i = 0; i < macros.length; i++) {
            const m = macros[i];
            pushTextGap(cursor, m.start);

            if (openerToCloser.has(i)) {
                const closerIdx = openerToCloser.get(i);
                const blockEnd = macros[closerIdx].end;
                const rawBlock = normalized.slice(m.start, blockEnd);
                const macroChunk = { kind: 'macro', rawText: rawBlock, stripped: false };
                ownerChunks.push(macroChunk);

                const resolvedBlock = markDroppableMacroLines(resolveTextString(rawBlock, evaluatedMap, 0));
                const evaluatedBlock = cleanupDroppedMacroLines(evaluateSillyTavernMacros(resolvedBlock, evaluatedMap, ctx));
                if (evaluatedBlock === '') {
                    macroChunk.stripped = true;
                } else {
                    rawEntries.push({
                        type: 'macro-text',
                        value: evaluatedBlock,
                        title: 'Evaluated macro block (edit in prompt/variables editor)',
                        ownerVar: owner.type === 'def' ? owner.def.varName : null,
                    });
                }

                i = closerIdx;
                cursor = blockEnd;
                continue;
            }

            const rawTag = normalized.slice(m.start, m.end);
            const parsed = extractGetVarMacroArg(normalized, m);

            if (parsed.kind === 'assignment') {
                ownerChunks.push({ kind: 'macro', rawText: rawTag, stripped: true });
                cursor = m.end;
                continue;
            }

            if (parsed.kind === 'getvar') {
                let varName = parsed.varName;
                if (varName !== null && varName.includes('{{')) {
                    varName = resolveTextString(varName, evaluatedMap, 1).trim();
                }
                ownerChunks.push({ kind: 'macro', rawText: rawTag, stripped: false });

                const source = varName !== null ? getEffectiveVarSource(varName, groups) : { kind: 'unresolved' };
                if (source.kind === 'unresolved' || visitingVars.has(varName)) {
                    rawEntries.push({
                        type: 'unresolved',
                        varName: varName || '',
                        value: rawTag,
                    });
                } else if (source.kind === 'computed') {
                    const evalVal = evaluatedMap.get(varName) ?? source.value;
                    rawEntries.push({
                        type: 'macro-text',
                        value: evalVal,
                        title: `Calculated via addvar for {{getvar::${varName}}} (edit in Upstream Vars)`,
                        ownerVar: varName,
                    });
                } else {
                    visitingVars.add(varName);
                    for (const def of source.defs) {
                        const sub = expandTemplate(def.editedValue ?? '', { type: 'def', def }, visitingVars);
                        rawEntries.push(...sub.entries);
                    }
                    visitingVars.delete(varName);
                }
                cursor = m.end;
                continue;
            }

            const macroChunk = { kind: 'macro', rawText: rawTag, stripped: false };
            ownerChunks.push(macroChunk);
            const resolvedInner = resolveTextString(rawTag, evaluatedMap, 0);
            const evaluatedTag = evaluateSillyTavernMacros(resolvedInner, evaluatedMap, ctx);
            if (evaluatedTag === '') {
                macroChunk.stripped = true;
            } else {
                rawEntries.push({
                    type: 'macro-text',
                    value: evaluatedTag,
                    title: `Macro: ${rawTag}`,
                    ownerVar: owner.type === 'def' ? owner.def.varName : null,
                });
            }
            cursor = m.end;
        }

        pushTextGap(cursor, normalized.length);

        // Hide standalone stripped macro line breaks from display while preserving them in leadingTrimmed
        for (let ci = 0; ci < ownerChunks.length; ci++) {
            const mc = ownerChunks[ci];
            if (mc.kind !== 'macro' || !mc.stripped) continue;

            const prev = ownerChunks[ci - 1];
            const next = ownerChunks[ci + 1];
            const prevEndsLineStart = !prev || (prev.kind === 'text' && (prev.editableText === '' || /(?:^|\n)[ \t]*$/.test(prev.editableText)));
            const nextStartsNewline = next && next.kind === 'text' && /^[ \t]*\n/.test(next.editableText);

            if (prevEndsLineStart && nextStartsNewline) {
                const nlMatch = next.editableText.match(/^[ \t]*\n/);
                if (nlMatch) {
                    next.leadingTrimmed += nlMatch[0];
                    next.editableText = next.editableText.slice(nlMatch[0].length);
                }
            }
        }

        const filteredEntries = rawEntries.filter(entry => {
            if (entry.type !== 'editable') return true;
            if (entry.chunk.editableText !== '') return true;
            const idx = entry.ownerChunks.indexOf(entry.chunk);
            const prev = entry.ownerChunks[idx - 1];
            const next = entry.ownerChunks[idx + 1];
            // Omit zero-length text gaps sandwiched by stripped macros or at document edges when empty
            if ((prev && prev.stripped) || (next && next.stripped)) {
                return false;
            }
            return ownerChunks.length === 1;
        });

        return { entries: filteredEntries, ownerChunks };
    }

    const root = expandTemplate(rawText, { type: 'prompt' }, new Set());
    return { items: root.entries, promptChunks: root.ownerChunks };
}

/* ---------------- Persistence ---------------- */

function getDirtyBindings() {
    return currentBindings.filter(b => b.editedValue !== b.originalValue);
}

function updateDirtyUi() {
    const dirtyCount = getDirtyBindings().length;
    const statusText = dirtyCount > 0
        ? `${dirtyCount} unsaved var edit${dirtyCount > 1 ? 's' : ''}`
        : '';

    const applyBtn = document.getElementById(UI_IDS.applyBtn);
    const statusEl = document.getElementById(UI_IDS.status);
    if (applyBtn) applyBtn.disabled = dirtyCount === 0;
    if (statusEl) statusEl.textContent = statusText;

    const previewApplyBtn = document.getElementById(UI_IDS.previewApplyBtn);
    const previewStatusEl = document.getElementById(UI_IDS.previewStatus);
    if (previewApplyBtn) previewApplyBtn.disabled = dirtyCount === 0;
    if (previewStatusEl) previewStatusEl.textContent = statusText;
}

function applyEditsToText(sourceText, edits) {
    const sorted = [...edits].sort((a, b) => b.valueStart - a.valueStart);
    let updated = sourceText;
    for (const edit of sorted) {
        if (updated.slice(edit.valueStart, edit.valueEnd) !== edit.originalValue) {
            console.warn('[PromptVarEditor] Source text shifted; skipping edit for', edit.varName);
            continue;
        }
        updated = updated.slice(0, edit.valueStart) + edit.editedValue + updated.slice(edit.valueEnd);
    }
    return updated;
}

async function commitDirtyBindings({ saveSettings = true, renderList = true } = {}) {
    const dirty = getDirtyBindings();
    if (dirty.length === 0) return 0;

    const ctx = getContext();
    const pm = await getPromptManager();
    const settingsPrompts = ctx?.chatCompletionSettings?.prompts || [];
    const pmPrompts = pm?.serviceSettings?.prompts || [];

    const bySource = new Map();
    for (const binding of dirty) {
        const key = binding.isCurrentPrompt ? '__current__' : binding.sourcePromptId;
        if (!bySource.has(key)) bySource.set(key, []);
        bySource.get(key).push(binding);
    }

    let appliedCount = 0;

    if (bySource.has('__current__')) {
        const edits = bySource.get('__current__');
        if (activeEditorEl && activeEditorEl.isConnected) {
            setNativeTextareaValue(activeEditorEl, applyEditsToText(getEditorValue(activeEditorEl), edits));
            appliedCount += edits.length;
        }
        bySource.delete('__current__');
    }

    for (const [sourceId, edits] of bySource.entries()) {
        const candidates = new Set([
            pm?.getPromptById?.(sourceId),
            settingsPrompts.find(p => p.identifier === sourceId),
            pmPrompts.find(p => p.identifier === sourceId),
        ].filter(Boolean));

        let updatedPrompt = null;
        for (const targetPrompt of candidates) {
            if (typeof targetPrompt.content === 'string') {
                targetPrompt.content = applyEditsToText(targetPrompt.content, edits);
                updatedPrompt = targetPrompt;
            }
        }

        if (updatedPrompt) {
            appliedCount += edits.length;
            if (pm?.tokenHandler?.getCounts) {
                const counts = pm.tokenHandler.getCounts();
                if (counts) counts[sourceId] = null;
            }
            if (pm?.updateQuickEdit && (sourceId === 'main' || sourceId === 'nsfw' || sourceId === 'jailbreak')) {
                pm.updateQuickEdit(sourceId, updatedPrompt);
            }
        }
    }

    if (appliedCount > 0 && saveSettings) {
        if (pm?.saveServiceSettings) {
            pm.saveServiceSettings();
        } else {
            ctx?.saveSettingsDebounced?.();
        }
    }

    if (appliedCount > 0 && renderList && pm?.renderDebounced) {
        pm.renderDebounced();
    }

    return appliedCount;
}

async function togglePromptEnabled(promptId, nextEnabled) {
    if (!promptId) return false;
    const ctx = getContext();
    const settings = ctx?.chatCompletionSettings;
    const pm = await getPromptManager();

    if (pm?.configuration?.toggleDisabled?.includes?.(promptId)) {
        if (typeof toastr !== 'undefined') {
            toastr.warning('This prompt cannot be toggled.');
        }
        return false;
    }

    let updated = false;
    const activeChar = pm?.activeCharacter ?? { id: pm?.configuration?.promptOrder?.dummyId ?? 100001 };

    if (pm && typeof pm.getPromptOrderEntry === 'function') {
        const entry = pm.getPromptOrderEntry(activeChar, promptId);
        if (entry) {
            entry.enabled = Boolean(nextEnabled);
            updated = true;
        }
    }

    if (!updated && pm && typeof pm.getPromptOrderForCharacter === 'function') {
        const order = pm.getPromptOrderForCharacter(activeChar) || [];
        const entry = order.find(o => o?.identifier === promptId);
        if (entry) {
            entry.enabled = Boolean(nextEnabled);
            updated = true;
        }
    }

    if (!updated && Array.isArray(settings?.prompt_order)) {
        const dummyId = pm?.configuration?.promptOrder?.dummyId ?? 100001;
        const charId = activeChar?.id ?? dummyId;
        const orderGroup =
            settings.prompt_order.find(o => o.character_id === charId) ||
            settings.prompt_order.find(o => o.character_id === dummyId) ||
            settings.prompt_order.find(o => o.character_id === 100001) ||
            settings.prompt_order.find(o => o.character_id === 100000) ||
            settings.prompt_order[0];
        const settingsEntry = orderGroup?.order?.find(o => o?.identifier === promptId);
        if (settingsEntry) {
            settingsEntry.enabled = Boolean(nextEnabled);
            updated = true;
        }
    }

    if (!updated) {
        console.warn('[PromptVarEditor] Could not find prompt_order entry for', promptId);
        if (typeof toastr !== 'undefined') {
            toastr.warning('Could not locate prompt toggle entry in the active prompt order.');
        }
        return false;
    }

    if (pm?.tokenHandler?.getCounts) {
        const counts = pm.tokenHandler.getCounts();
        if (counts) counts[promptId] = null;
    }

    if (typeof pm?.saveServiceSettings === 'function') {
        await pm.saveServiceSettings();
    } else {
        ctx?.saveSettingsDebounced?.();
    }

    if (typeof pm?.render === 'function') {
        pm.render();
    } else if (typeof pm?.renderDebounced === 'function') {
        pm.renderDebounced();
    }

    return true;
}

/* ---------------- Floating Overlay UI ---------------- */

function isolateFromOutsideClose(el) {
    for (const evtName of ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'focusin']) {
        el.addEventListener(evtName, (ev) => {
            ev.stopPropagation();
        }, false);
    }
}

function ensureFloatingUi() {
    if (document.getElementById(UI_IDS.toggleBtn)) return;

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.id = UI_IDS.toggleBtn;
    toggleBtn.className = 'st-pve-floating-toggle';
    toggleBtn.style.display = 'none';
    toggleBtn.title = 'Toggle inline editor for upstream {{setvar}} / {{addvar}} definitions';
    toggleBtn.innerHTML = '<i class="fa-solid fa-code-branch"></i> <span class="st-pve-toggle-label">Upstream Vars (0)</span>';

    // Prevent stealing focus from the editor or bubbling to click-outside handlers
    toggleBtn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
    });
    isolateFromOutsideClose(toggleBtn);

    toggleBtn.addEventListener('click', () => {
        const settings = getSettings();
        settings.expanded = !settings.expanded;
        if (settings.expanded) {
            isPreviewOpen = false;
        }
        saveExtensionSettings();
        refreshPanel({ preserveUnsaved: true, forceRebuild: true });
    });

    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.id = UI_IDS.previewBtn;
    previewBtn.className = 'st-pve-floating-toggle';
    previewBtn.title = 'Toggle read-only preview of this prompt with variables rendered';
    previewBtn.innerHTML = '<i class="fa-solid fa-eye"></i> <span class="st-pve-preview-label">Preview</span>';

    previewBtn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
    });
    isolateFromOutsideClose(previewBtn);

    previewBtn.addEventListener('click', () => {
        isPreviewOpen = !isPreviewOpen;
        if (isPreviewOpen) {
            const settings = getSettings();
            if (settings.expanded) {
                settings.expanded = false;
                saveExtensionSettings();
            }
        }
        refreshPanel({ preserveUnsaved: true, forceRebuild: true });
    });

    const bar = document.createElement('div');
    bar.id = UI_IDS.bar;
    bar.className = 'st-pve-floating-bar';
    bar.style.display = 'none';
    isolateFromOutsideClose(bar);
    bar.appendChild(toggleBtn);
    bar.appendChild(previewBtn);

    const panel = document.createElement('div');
    panel.id = UI_IDS.panel;
    panel.className = 'st-pve-floating-panel';
    panel.style.display = 'none';
    isolateFromOutsideClose(panel);

    const toolbar = document.createElement('div');
    toolbar.className = 'st-pve-toolbar';

    const tabs = document.createElement('div');
    tabs.className = 'st-pve-tabs';

    const tabVars = document.createElement('button');
    tabVars.type = 'button';
    tabVars.id = UI_IDS.tabVars;
    tabVars.className = 'menu_button st-pve-tab-btn st-pve-tab-active';
    tabVars.textContent = 'Edit Variables';
    tabVars.addEventListener('click', () => {
        activeTab = 'vars';
        renderPanel(currentGroups, currentVarNames, true);
    });

    const tabPreview = document.createElement('button');
    tabPreview.type = 'button';
    tabPreview.id = UI_IDS.tabPreview;
    tabPreview.className = 'menu_button st-pve-tab-btn';
    tabPreview.textContent = 'Resolved Preview';
    tabPreview.addEventListener('click', () => {
        activeTab = 'preview';
        renderPanel(currentGroups, currentVarNames, true);
    });

    tabs.appendChild(tabVars);
    tabs.appendChild(tabPreview);
    toolbar.appendChild(tabs);

    const toolbarActions = document.createElement('div');
    toolbarActions.className = 'st-pve-toolbar-actions';

    const status = document.createElement('span');
    status.id = UI_IDS.status;
    status.className = 'st-pve-status';
    toolbarActions.appendChild(status);

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.id = UI_IDS.applyBtn;
    applyBtn.className = 'menu_button st-pve-apply-btn';
    applyBtn.disabled = true;
    applyBtn.innerHTML = '<i class="fa-solid fa-check"></i> Apply Upstream';
    applyBtn.addEventListener('click', async () => {
        const count = await commitDirtyBindings({ saveSettings: true, renderList: true });
        if (count > 0) {
            await refreshPanel({ preserveUnsaved: false, forceRebuild: true });
            if (typeof toastr !== 'undefined') {
                toastr.success(`Updated ${count} upstream variable definition${count > 1 ? 's' : ''}.`);
            }
        }
    });
    toolbarActions.appendChild(applyBtn);

    const findToggleBtn = document.createElement('button');
    findToggleBtn.type = 'button';
    findToggleBtn.id = UI_IDS.findToggleBtn;
    findToggleBtn.className = 'menu_button st-pve-expand-btn st-pve-find-toggle-btn';
    findToggleBtn.title = 'Find & Replace across all upstream variables (Ctrl+F)';
    findToggleBtn.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i>';
    findToggleBtn.addEventListener('click', () => {
        isFindBarOpen = !isFindBarOpen;
        if (activeTab !== 'vars') {
            activeTab = 'vars';
        }
        renderPanel(currentGroups, currentVarNames, true);
        if (isFindBarOpen) {
            requestAnimationFrame(() => document.getElementById(UI_IDS.findInput)?.focus());
        }
    });
    toolbarActions.appendChild(findToggleBtn);

    const expandBtn = document.createElement('button');
    expandBtn.type = 'button';
    expandBtn.id = UI_IDS.expandBtn;
    expandBtn.className = 'menu_button st-pve-expand-btn';
    expandBtn.title = 'Maximize editor size';
    expandBtn.innerHTML = '<i class="fa-solid fa-expand"></i>';
    expandBtn.addEventListener('click', () => {
        const settings = getSettings();
        settings.maximized = !settings.maximized;
        saveExtensionSettings();
        renderPanel(currentGroups, currentVarNames, true);
    });
    toolbarActions.appendChild(expandBtn);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.id = UI_IDS.closeBtn;
    closeBtn.className = 'menu_button st-pve-close-btn';
    closeBtn.title = 'Collapse panel';
    closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    closeBtn.addEventListener('click', () => {
        const settings = getSettings();
        settings.expanded = false;
        saveExtensionSettings();
        refreshPanel({ preserveUnsaved: true });
    });
    toolbarActions.appendChild(closeBtn);

    toolbar.appendChild(toolbarActions);
    panel.appendChild(toolbar);

    const findBar = document.createElement('div');
    findBar.id = UI_IDS.findBar;
    findBar.className = 'st-pve-find-bar';
    findBar.style.display = 'none';

    const findRow1 = document.createElement('div');
    findRow1.className = 'st-pve-find-row';

    const findInput = document.createElement('input');
    findInput.type = 'text';
    findInput.id = UI_IDS.findInput;
    findInput.className = 'text_pole st-pve-find-input';
    findInput.placeholder = 'Find across all upstream vars...';
    findRow1.appendChild(findInput);

    const findCaseBtn = document.createElement('button');
    findCaseBtn.type = 'button';
    findCaseBtn.id = UI_IDS.findCaseBtn;
    findCaseBtn.className = 'menu_button st-pve-find-btn';
    findCaseBtn.title = 'Match Case';
    findCaseBtn.textContent = 'Aa';
    findCaseBtn.addEventListener('click', () => {
        findMatchCase = !findMatchCase;
        findCaseBtn.classList.toggle('st-pve-tab-active', findMatchCase);
        findMatchIndex = 0;
        updateFindMatchesUi();
    });
    findRow1.appendChild(findCaseBtn);

    const findRegexBtn = document.createElement('button');
    findRegexBtn.type = 'button';
    findRegexBtn.id = UI_IDS.findRegexBtn;
    findRegexBtn.className = 'menu_button st-pve-find-btn';
    findRegexBtn.title = 'Use Regular Expression';
    findRegexBtn.textContent = '.*';
    findRegexBtn.addEventListener('click', () => {
        findUseRegex = !findUseRegex;
        findRegexBtn.classList.toggle('st-pve-tab-active', findUseRegex);
        findMatchIndex = 0;
        updateFindMatchesUi();
    });
    findRow1.appendChild(findRegexBtn);

    const findCount = document.createElement('span');
    findCount.id = UI_IDS.findCount;
    findCount.className = 'st-pve-find-count';
    findCount.textContent = '0 matches';
    findRow1.appendChild(findCount);

    const findPrevBtn = document.createElement('button');
    findPrevBtn.type = 'button';
    findPrevBtn.id = UI_IDS.findPrevBtn;
    findPrevBtn.className = 'menu_button st-pve-find-btn';
    findPrevBtn.title = 'Previous Match';
    findPrevBtn.innerHTML = '<i class="fa-solid fa-chevron-up"></i>';
    findPrevBtn.addEventListener('click', () => navigateFindMatch(-1));
    findRow1.appendChild(findPrevBtn);

    const findNextBtn = document.createElement('button');
    findNextBtn.type = 'button';
    findNextBtn.id = UI_IDS.findNextBtn;
    findNextBtn.className = 'menu_button st-pve-find-btn';
    findNextBtn.title = 'Next Match';
    findNextBtn.innerHTML = '<i class="fa-solid fa-chevron-down"></i>';
    findNextBtn.addEventListener('click', () => navigateFindMatch(1));
    findRow1.appendChild(findNextBtn);

    const findRow2 = document.createElement('div');
    findRow2.className = 'st-pve-find-row';

    const replaceInput = document.createElement('input');
    replaceInput.type = 'text';
    replaceInput.id = UI_IDS.replaceInput;
    replaceInput.className = 'text_pole st-pve-find-input';
    replaceInput.placeholder = 'Replace with...';
    findRow2.appendChild(replaceInput);

    const replaceOneBtn = document.createElement('button');
    replaceOneBtn.type = 'button';
    replaceOneBtn.id = UI_IDS.replaceOneBtn;
    replaceOneBtn.className = 'menu_button st-pve-find-btn';
    replaceOneBtn.textContent = 'Replace';
    replaceOneBtn.addEventListener('click', () => replaceCurrentMatch());
    findRow2.appendChild(replaceOneBtn);

    const replaceAllBtn = document.createElement('button');
    replaceAllBtn.type = 'button';
    replaceAllBtn.id = UI_IDS.replaceAllBtn;
    replaceAllBtn.className = 'menu_button st-pve-find-btn';
    replaceAllBtn.textContent = 'Replace All';
    replaceAllBtn.addEventListener('click', () => replaceAllMatches());
    findRow2.appendChild(replaceAllBtn);

    findInput.addEventListener('input', () => {
        findMatchIndex = 0;
        updateFindMatchesUi();
    });
    findInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            navigateFindMatch(ev.shiftKey ? -1 : 1);
        }
    });
    replaceInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            replaceCurrentMatch();
        }
    });

    findBar.appendChild(findRow1);
    findBar.appendChild(findRow2);
    panel.appendChild(findBar);

    const body = document.createElement('div');
    body.id = UI_IDS.body;
    body.className = 'st-pve-body';
    panel.appendChild(body);

    const previewOverlay = document.createElement('div');
    previewOverlay.id = UI_IDS.previewOverlay;
    previewOverlay.className = 'st-pve-preview-overlay';
    previewOverlay.style.display = 'none';
    isolateFromOutsideClose(previewOverlay);

    const previewToolbar = document.createElement('div');
    previewToolbar.className = 'st-pve-toolbar';

    const previewTitleWrap = document.createElement('div');
    previewTitleWrap.className = 'st-pve-preview-title-wrap';

    const previewTitle = document.createElement('span');
    previewTitle.className = 'st-pve-toolbar-title';
    previewTitle.textContent = 'Rendered Prompt Preview';
    previewTitleWrap.appendChild(previewTitle);

    const readonlyBadge = document.createElement('span');
    readonlyBadge.className = 'st-pve-readonly-pill';
    readonlyBadge.textContent = 'Editable';
    readonlyBadge.title = 'Click any text or highlighted variable to edit directly';
    previewTitleWrap.appendChild(readonlyBadge);

    previewToolbar.appendChild(previewTitleWrap);

    const previewActions = document.createElement('div');
    previewActions.className = 'st-pve-toolbar-actions';

    const previewStatus = document.createElement('span');
    previewStatus.id = UI_IDS.previewStatus;
    previewStatus.className = 'st-pve-status';
    previewActions.appendChild(previewStatus);

    const previewApplyBtn = document.createElement('button');
    previewApplyBtn.type = 'button';
    previewApplyBtn.id = UI_IDS.previewApplyBtn;
    previewApplyBtn.className = 'menu_button st-pve-apply-btn';
    previewApplyBtn.disabled = true;
    previewApplyBtn.innerHTML = '<i class="fa-solid fa-check"></i> Apply Upstream';
    previewApplyBtn.addEventListener('click', async () => {
        const count = await commitDirtyBindings({ saveSettings: true, renderList: true });
        if (count > 0) {
            await refreshPanel({ preserveUnsaved: false, forceRebuild: true });
            if (typeof toastr !== 'undefined') {
                toastr.success(`Updated ${count} upstream variable definition${count > 1 ? 's' : ''}.`);
            }
        }
    });
    previewActions.appendChild(previewApplyBtn);

    const previewCopyBtn = document.createElement('button');
    previewCopyBtn.type = 'button';
    previewCopyBtn.id = UI_IDS.previewCopyBtn;
    previewCopyBtn.className = 'menu_button st-pve-copy-btn';
    previewCopyBtn.innerHTML = '<i class="fa-solid fa-copy"></i> Copy';
    previewCopyBtn.addEventListener('click', async () => {
        const text = buildResolvedPreviewText(getEditorValue(activeEditorEl), currentGroups);
        try {
            await navigator.clipboard.writeText(text);
            if (typeof toastr !== 'undefined') toastr.success('Copied rendered prompt preview.');
        } catch {
            // Ignore clipboard denial
        }
    });
    previewActions.appendChild(previewCopyBtn);

    const previewCloseBtn = document.createElement('button');
    previewCloseBtn.type = 'button';
    previewCloseBtn.id = UI_IDS.previewCloseBtn;
    previewCloseBtn.className = 'menu_button st-pve-close-btn';
    previewCloseBtn.title = 'Close preview';
    previewCloseBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    previewCloseBtn.addEventListener('click', () => {
        isPreviewOpen = false;
        refreshPanel({ preserveUnsaved: true });
    });
    previewActions.appendChild(previewCloseBtn);

    previewToolbar.appendChild(previewActions);
    previewOverlay.appendChild(previewToolbar);

    const previewContent = document.createElement('div');
    previewContent.id = UI_IDS.previewContent;
    previewContent.className = 'st-pve-preview-content';
    previewOverlay.appendChild(previewContent);

    document.body.appendChild(panel);
    document.body.appendChild(previewOverlay);
    document.body.appendChild(bar);
}

function autoResizeTextarea(el) {
    if (el.closest('.st-pve-focus-card')) {
        el.style.height = '';
        return;
    }
    const scrollParent = el.closest(`#${UI_IDS.body}`);
    const prevScrollTop = scrollParent ? scrollParent.scrollTop : 0;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight + 2, 110), 480)}px`;
    if (scrollParent) {
        scrollParent.scrollTop = prevScrollTop;
    }
}

function buildFindRegex() {
    const query = document.getElementById(UI_IDS.findInput)?.value ?? '';
    if (!query) return { regex: null, error: null };
    try {
        const pattern = findUseRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return { regex: new RegExp(pattern, findMatchCase ? 'g' : 'gi'), error: null };
    } catch (err) {
        return { regex: null, error: err?.message || 'Invalid regex' };
    }
}

function collectAllFindMatches() {
    const { regex, error } = buildFindRegex();
    if (error) return { matches: [], error };
    if (!regex) return { matches: [], error: null };

    const matches = [];
    for (const group of currentGroups) {
        for (const def of group.definitions) {
            const text = def.editedValue ?? '';
            if (!text) continue;
            regex.lastIndex = 0;
            let m;
            while ((m = regex.exec(text)) !== null) {
                if (m[0].length === 0) {
                    regex.lastIndex++;
                    continue;
                }
                matches.push({
                    def,
                    start: m.index,
                    end: m.index + m[0].length,
                    text: m[0],
                });
            }
        }
    }
    return { matches, error: null };
}

function updateFindMatchesUi() {
    const countEl = document.getElementById(UI_IDS.findCount);
    if (!countEl) return;

    const query = document.getElementById(UI_IDS.findInput)?.value ?? '';
    if (!query) {
        countEl.classList.remove('st-pve-find-error');
        countEl.textContent = '0 matches';
        return;
    }

    const { matches, error } = collectAllFindMatches();
    if (error) {
        countEl.classList.add('st-pve-find-error');
        countEl.textContent = 'Bad regex';
        countEl.title = error;
        return;
    }

    countEl.classList.remove('st-pve-find-error');
    countEl.title = '';
    if (matches.length === 0) {
        countEl.textContent = 'No matches';
        findMatchIndex = 0;
    } else {
        if (findMatchIndex >= matches.length) findMatchIndex = 0;
        if (findMatchIndex < 0) findMatchIndex = matches.length - 1;
        countEl.textContent = `${findMatchIndex + 1} / ${matches.length}`;
    }
}

function focusFindMatch(match) {
    if (!match) return;
    const body = document.getElementById(UI_IDS.body);
    if (!body) return;

    if (focusedBindingId && focusedBindingId !== match.def.id) {
        focusedBindingId = match.def.id;
        renderPanel(currentGroups, currentVarNames, true);
    }

    requestAnimationFrame(() => {
        const textareas = body.querySelectorAll('textarea[data-binding-id]');
        let targetTa = null;
        for (const ta of textareas) {
            if (ta.dataset.bindingId === match.def.id) {
                targetTa = ta;
                break;
            }
        }
        if (!targetTa) return;
        targetTa.scrollIntoView({ block: 'nearest' });
        targetTa.focus();
        targetTa.setSelectionRange(match.start, match.end);
    });
}

function navigateFindMatch(delta) {
    const { matches, error } = collectAllFindMatches();
    if (error || matches.length === 0) {
        updateFindMatchesUi();
        return;
    }
    findMatchIndex = (findMatchIndex + delta + matches.length) % matches.length;
    updateFindMatchesUi();
    focusFindMatch(matches[findMatchIndex]);
}

function replaceCurrentMatch() {
    const { matches, error } = collectAllFindMatches();
    if (error || matches.length === 0) {
        updateFindMatchesUi();
        return;
    }
    if (findMatchIndex >= matches.length) findMatchIndex = 0;
    const match = matches[findMatchIndex];
    const replaceVal = document.getElementById(UI_IDS.replaceInput)?.value ?? '';

    let replacement = replaceVal;
    if (findUseRegex) {
        const singleRegex = new RegExp(
            document.getElementById(UI_IDS.findInput)?.value ?? '',
            findMatchCase ? '' : 'i',
        );
        replacement = match.text.replace(singleRegex, replaceVal);
    }

    const oldText = match.def.editedValue ?? '';
    match.def.editedValue = oldText.slice(0, match.start) + replacement + oldText.slice(match.end);

    renderPanel(currentGroups, currentVarNames, true);
    updateDirtyUi();

    const after = collectAllFindMatches();
    if (after.matches.length > 0) {
        if (findMatchIndex >= after.matches.length) findMatchIndex = 0;
        updateFindMatchesUi();
        focusFindMatch(after.matches[findMatchIndex]);
    } else {
        updateFindMatchesUi();
    }
}

function replaceAllMatches() {
    const { regex, error } = buildFindRegex();
    if (error || !regex) {
        updateFindMatchesUi();
        return;
    }

    const replaceVal = document.getElementById(UI_IDS.replaceInput)?.value ?? '';
    let totalReplaced = 0;
    let varsChanged = 0;

    for (const def of currentBindings) {
        const text = def.editedValue ?? '';
        if (!text) continue;
        regex.lastIndex = 0;
        let countInDef = 0;
        const updated = text.replace(regex, (...args) => {
            countInDef++;
            if (findUseRegex) {
                const fullMatch = args[0];
                const singleRegex = new RegExp(
                    document.getElementById(UI_IDS.findInput)?.value ?? '',
                    findMatchCase ? '' : 'i',
                );
                return fullMatch.replace(singleRegex, replaceVal);
            }
            return replaceVal;
        });
        if (countInDef > 0 && updated !== text) {
            def.editedValue = updated;
            totalReplaced += countInDef;
            varsChanged++;
        }
    }

    if (totalReplaced > 0) {
        findMatchIndex = 0;
        renderPanel(currentGroups, currentVarNames, true);
        updateDirtyUi();
        if (typeof toastr !== 'undefined') {
            toastr.success(`Replaced ${totalReplaced} match${totalReplaced > 1 ? 'es' : ''} across ${varsChanged} definition${varsChanged > 1 ? 's' : ''}.`);
        }
    }
    updateFindMatchesUi();
}

function extractEditableChunkText(root) {
    const nodes = root.childNodes;
    if (nodes.length === 0) return '';
    let raw = extractContentEditableText(root);
    const last = nodes[nodes.length - 1];
    if (last instanceof HTMLBRElement && raw.endsWith('\n')) {
        raw = raw.slice(0, -1);
    }
    return raw;
}

function insertPlainTextAtCursor(text) {
    if (typeof document.execCommand === 'function') {
        try {
            if (document.execCommand('insertText', false, text)) return;
        } catch {
            // Fallback to Range insertion
        }
    }
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(text);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
}

function computePreviewSignature(rawText, groups) {
    return `${currentPromptId || ''}::${rawText}::${groups.map(g => g.definitions.map(d => `${d.id}=${d.sourceEnabled ? 1 : 0}:${d.editedValue}`).join('|')).join(';')}`;
}

function renderPreviewOverlay(groups, forceRebuild = false) {
    const previewOverlay = document.getElementById(UI_IDS.previewOverlay);
    const previewContent = document.getElementById(UI_IDS.previewContent);
    if (!previewOverlay || !previewContent) return;

    const shouldShow = Boolean(isPreviewOpen && activeEditorEl);
    previewOverlay.style.display = shouldShow ? 'flex' : 'none';
    if (!shouldShow) return;

    updateDirtyUi();

    const rawText = getEditorValue(activeEditorEl);
    const sig = computePreviewSignature(rawText, groups);
    if (!forceRebuild && sig === lastPreviewSignature && previewContent.childNodes.length > 0) {
        return;
    }
    lastPreviewSignature = sig;

    const prevScrollTop = previewContent.scrollTop;
    const { items } = buildEditablePreviewItems(rawText, groups);
    previewContent.innerHTML = '';

    const probe = document.createElement('span');
    probe.contentEditable = 'plaintext-only';
    const editableMode = probe.contentEditable === 'plaintext-only' ? 'plaintext-only' : 'true';

    const frag = document.createDocumentFragment();
    for (const item of items) {
        if (item.type === 'editable') {
            const span = document.createElement('span');
            span.className = 'st-pve-editable-chunk';
            if (item.owner.type === 'def') {
                span.classList.add('st-pve-rendered-var');
                span.title = `Editable variable: {{getvar::${item.owner.def.varName}}} (from ${item.owner.def.sourcePromptName})`;
                span.dataset.pveDefId = item.owner.def.id;
                span.dataset.pveChunkIdx = String(item.ownerChunks.indexOf(item.chunk));
            } else {
                span.title = 'Editable prompt text (syncs directly to prompt editor)';
            }

            span.contentEditable = editableMode;
            span.spellcheck = false;
            span.textContent = item.chunk.editableText;

            span.addEventListener('paste', (ev) => {
                ev.preventDefault();
                const plain = (ev.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n');
                insertPlainTextAtCursor(plain);
                span.dispatchEvent(new Event('input', { bubbles: true }));
            });

            span.addEventListener('input', () => {
                const prevChunkLen = item.chunk.editableText.length;
                const nextChunkText = extractEditableChunkText(span);
                const delta = nextChunkText.length - prevChunkLen;
                item.chunk.editableText = nextChunkText;

                const reconstructed = item.ownerChunks
                    .map(c => (c.kind === 'text' ? `${c.leadingTrimmed}${c.editableText}` : c.rawText))
                    .join('');

                if (item.owner.type === 'prompt') {
                    if (delta !== 0) {
                        const editedPos = item.chunk.origEnd;
                        for (const b of currentBindings) {
                            if (b.isCurrentPrompt && b.valueStart >= editedPos) {
                                b.valueStart += delta;
                                b.valueEnd += delta;
                            }
                        }
                        for (const c of item.ownerChunks) {
                            if (c.kind === 'text' && c.origStart >= editedPos) {
                                c.origStart += delta;
                                c.origEnd += delta;
                            }
                        }
                        item.chunk.origEnd += delta;
                    }

                    if (activeEditorEl && activeEditorEl.isConnected) {
                        isSyncingFromPreview = true;
                        try {
                            setNativeTextareaValue(activeEditorEl, reconstructed);
                            lastCheckedText = reconstructed;
                        } finally {
                            isSyncingFromPreview = false;
                        }
                    }
                    lastPreviewSignature = computePreviewSignature(reconstructed, currentGroups);
                } else {
                    item.owner.def.editedValue = reconstructed;
                    const chunkIdx = span.dataset.pveChunkIdx;
                    const siblings = previewContent.querySelectorAll('.st-pve-editable-chunk[data-pve-def-id]');
                    for (const sib of siblings) {
                        if (sib !== span && sib.dataset.pveDefId === item.owner.def.id && sib.dataset.pveChunkIdx === chunkIdx) {
                            sib.textContent = nextChunkText;
                        }
                    }
                    lastPreviewSignature = computePreviewSignature(getEditorValue(activeEditorEl), currentGroups);
                    updateDirtyUi();
                }
            });

            frag.appendChild(span);
        } else if (item.type === 'macro-text') {
            const span = document.createElement('span');
            span.className = 'st-pve-preview-macro';
            if (item.ownerVar) span.classList.add('st-pve-rendered-var');
            span.title = item.title || 'Evaluated macro';
            span.textContent = item.value;
            frag.appendChild(span);
        } else if (item.type === 'unresolved') {
            const span = document.createElement('span');
            span.className = 'st-pve-unresolved-var';
            span.title = `Unresolved variable: ${item.varName}`;
            span.textContent = item.value;
            frag.appendChild(span);
        }
    }

    previewContent.appendChild(frag);
    previewContent.scrollTop = prevScrollTop;
}

function renderPanel(groups, varNames, forceRebuild = false) {
    const bar = document.getElementById(UI_IDS.bar);
    const toggleBtn = document.getElementById(UI_IDS.toggleBtn);
    const previewBtn = document.getElementById(UI_IDS.previewBtn);
    const panel = document.getElementById(UI_IDS.panel);
    const body = document.getElementById(UI_IDS.body);
    const tabVars = document.getElementById(UI_IDS.tabVars);
    const tabPreview = document.getElementById(UI_IDS.tabPreview);
    if (!bar || !toggleBtn || !panel || !body) return;

    const settings = getSettings();
    const hasEditor = Boolean(activeEditorEl);
    const shouldShowBar = hasEditor || Boolean(settings.forceShow);

    bar.style.display = shouldShowBar ? 'inline-flex' : 'none';
    toggleBtn.style.display = shouldShowBar ? 'inline-flex' : 'none';
    toggleBtn.classList.toggle('st-pve-active', Boolean(settings.expanded && shouldShowBar));

    const labelEl = toggleBtn.querySelector('.st-pve-toggle-label');
    if (labelEl) {
        labelEl.textContent = `Upstream Vars (${varNames.length})`;
    }

    if (previewBtn) {
        previewBtn.style.display = shouldShowBar ? 'inline-flex' : 'none';
        previewBtn.disabled = !hasEditor;
        previewBtn.classList.toggle('st-pve-active', Boolean(isPreviewOpen && hasEditor));
    }

    renderPreviewOverlay(groups, forceRebuild);

    const showPanel = Boolean(shouldShowBar && settings.expanded && !isPreviewOpen);
    panel.style.display = showPanel ? 'flex' : 'none';
    panel.classList.toggle('st-pve-maximized', Boolean(settings.maximized));

    const expandBtn = document.getElementById(UI_IDS.expandBtn);
    if (expandBtn) {
        expandBtn.innerHTML = settings.maximized
            ? '<i class="fa-solid fa-compress"></i>'
            : '<i class="fa-solid fa-expand"></i>';
        expandBtn.title = settings.maximized ? 'Restore editor size' : 'Maximize editor size';
    }

    let focusedGroup = null;
    let focusedDef = null;
    if (focusedBindingId) {
        for (const g of groups) {
            const match = g.definitions.find(d => d.id === focusedBindingId);
            if (match) {
                focusedGroup = g;
                focusedDef = match;
                break;
            }
        }
        if (!focusedDef) {
            focusedBindingId = null;
        }
    }

    const isFocusOpen = Boolean(showPanel && activeTab === 'vars' && activeEditorEl && focusedDef);
    panel.classList.toggle('st-pve-focus-open', isFocusOpen);
    body.classList.toggle('st-pve-focus-mode', isFocusOpen);

    if (!showPanel) {
        updateDirtyUi();
        return;
    }

    tabVars?.classList.toggle('st-pve-tab-active', activeTab === 'vars');
    tabPreview?.classList.toggle('st-pve-tab-active', activeTab === 'preview');

    const findToggleBtn = document.getElementById(UI_IDS.findToggleBtn);
    const findBar = document.getElementById(UI_IDS.findBar);
    const showFindBar = Boolean(isFindBarOpen && activeTab === 'vars');
    findToggleBtn?.classList.toggle('st-pve-tab-active', showFindBar);
    if (findBar) {
        findBar.style.display = showFindBar ? 'flex' : 'none';
    }
    if (showFindBar) {
        updateFindMatchesUi();
    }

    const signature = activeTab === 'preview'
        ? `preview::${currentPromptId || ''}::${settings.maximized ? 1 : 0}::${getEditorValue(activeEditorEl)}::${groups.map(g => g.definitions.map(d => `${d.id}=${d.sourceEnabled ? 1 : 0}:${d.editedValue}`).join('|')).join(';')}`
        : `vars::${currentPromptId || ''}::${settings.maximized ? 1 : 0}::${focusedBindingId || ''}::${activeEditorEl ? '1' : '0'}::${groups.map(g => `${g.varName}:${g.isNested ? 1 : 0}:${g.definitions.map(d => `${d.id}:${d.originalValue}:${d.overwritten ? 1 : 0}:${d.sourceEnabled ? 1 : 0}`).join('|')}`).join(';')}`;

    if (!forceRebuild && signature === lastRenderSignature && body.childElementCount > 0) {
        updateDirtyUi();
        return;
    }
    lastRenderSignature = signature;

    const prevScrollTop = body.scrollTop;
    body.innerHTML = '';

    if (activeTab === 'preview') {
        const previewWrap = document.createElement('div');
        previewWrap.className = 'st-pve-preview-wrap';

        const previewActions = document.createElement('div');
        previewActions.className = 'st-pve-preview-actions';

        const note = document.createElement('span');
        note.className = 'st-pve-preview-note';
        note.textContent = 'Substitutes {{getvar::...}} using enabled upstream definitions (including unsaved edits):';
        previewActions.appendChild(note);

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'menu_button st-pve-copy-btn';
        copyBtn.innerHTML = '<i class="fa-solid fa-copy"></i> Copy';
        const resolved = buildResolvedPreviewText(getEditorValue(activeEditorEl), groups);
        copyBtn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(resolved);
                if (typeof toastr !== 'undefined') toastr.success('Copied resolved preview.');
            } catch {
                // Ignore clipboard denial
            }
        });
        previewActions.appendChild(copyBtn);
        previewWrap.appendChild(previewActions);

        const pre = document.createElement('pre');
        pre.className = 'st-pve-preview-box';
        pre.textContent = resolved || '(No active prompt detected)';
        previewWrap.appendChild(pre);

        body.appendChild(previewWrap);
        updateDirtyUi();
        return;
    }

    if (!activeEditorEl) {
        const empty = document.createElement('div');
        empty.className = 'st-pve-empty';
        empty.textContent = 'Open a prompt editor to inspect and edit its {{getvar::...}} variables.';
        body.appendChild(empty);
        updateDirtyUi();
        return;
    }

    if (varNames.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'st-pve-empty';
        empty.textContent = 'No {{getvar::...}} references found in this prompt.';
        body.appendChild(empty);
        updateDirtyUi();
        return;
    }

    const createBindingCard = (def, { focused = false } = {}) => {
        const card = document.createElement('div');
        card.className = 'st-pve-card';
        if (focused) card.classList.add('st-pve-focus-card');
        if (def.overwritten) card.classList.add('st-pve-overwritten');
        if (!def.sourceEnabled) card.classList.add('st-pve-disabled');

        const meta = document.createElement('div');
        meta.className = 'st-pve-card-meta';

        const leftMeta = document.createElement('div');
        leftMeta.className = 'st-pve-card-meta-left';

        const typeBadge = document.createElement('span');
        typeBadge.className = `st-pve-badge st-pve-badge-${def.macroType}`;
        typeBadge.textContent = def.macroType;
        leftMeta.appendChild(typeBadge);

        const sourceSpan = document.createElement('span');
        sourceSpan.className = 'st-pve-source';
        sourceSpan.textContent = `From: ${def.sourcePromptName}`;
        leftMeta.appendChild(sourceSpan);

        if (!def.sourceEnabled) {
            const disabledBadge = document.createElement('span');
            disabledBadge.className = 'st-pve-pill st-pve-pill-warn';
            disabledBadge.textContent = 'Disabled';
            leftMeta.appendChild(disabledBadge);
        }

        if (def.overwritten) {
            const overBadge = document.createElement('span');
            overBadge.className = 'st-pve-pill st-pve-pill-muted';
            overBadge.textContent = 'Overwritten below';
            leftMeta.appendChild(overBadge);
        }

        meta.appendChild(leftMeta);

        const actions = document.createElement('div');
        actions.className = 'st-pve-card-actions';

        const revertBtn = document.createElement('button');
        revertBtn.type = 'button';
        revertBtn.className = 'menu_button st-pve-revert-btn';
        revertBtn.title = 'Revert changes to this variable';
        revertBtn.innerHTML = '<i class="fa-solid fa-rotate-left"></i>';
        revertBtn.style.visibility = def.editedValue !== def.originalValue ? 'visible' : 'hidden';
        actions.appendChild(revertBtn);

        if (!focused) {
            const cardExpandBtn = document.createElement('button');
            cardExpandBtn.type = 'button';
            cardExpandBtn.className = 'menu_button st-pve-card-expand-btn';
            cardExpandBtn.title = 'Open in expanded editor';
            cardExpandBtn.innerHTML = '<i class="fa-solid fa-up-right-and-down-left-from-center"></i>';
            cardExpandBtn.addEventListener('click', () => {
                focusedBindingId = def.id;
                renderPanel(groups, varNames, true);
            });
            actions.appendChild(cardExpandBtn);
        }

        if (!def.isCurrentPrompt) {
            const promptToggleBtn = document.createElement('button');
            promptToggleBtn.type = 'button';
            promptToggleBtn.className = `menu_button st-pve-prompt-toggle ${def.sourceEnabled ? 'st-pve-prompt-on' : 'st-pve-prompt-off'}`;
            promptToggleBtn.setAttribute('aria-pressed', def.sourceEnabled ? 'true' : 'false');
            promptToggleBtn.title = def.sourceEnabled
                ? `Turn off prompt "${def.sourcePromptName}"`
                : `Turn on prompt "${def.sourcePromptName}"`;
            promptToggleBtn.innerHTML = def.sourceEnabled
                ? '<i class="fa-solid fa-toggle-on"></i> <span>On</span>'
                : '<i class="fa-solid fa-toggle-off"></i> <span>Off</span>';

            promptToggleBtn.addEventListener('click', async () => {
                promptToggleBtn.disabled = true;
                try {
                    const ok = await togglePromptEnabled(def.sourcePromptId, !def.sourceEnabled);
                    if (ok) {
                        await refreshPanel({ preserveUnsaved: true, forceRebuild: true });
                    }
                } finally {
                    promptToggleBtn.disabled = false;
                }
            });

            actions.appendChild(promptToggleBtn);
        }

        meta.appendChild(actions);
        card.appendChild(meta);

        const textarea = document.createElement('textarea');
        textarea.className = 'text_pole st-pve-textarea';
        textarea.dataset.bindingId = def.id;
        textarea.value = def.editedValue;
        textarea.placeholder = `(empty ${def.macroType} value)`;

        const syncCardState = () => {
            const isDirty = def.editedValue !== def.originalValue;
            card.classList.toggle('st-pve-dirty', isDirty);
            revertBtn.style.visibility = isDirty ? 'visible' : 'hidden';
            updateDirtyUi();
        };

        textarea.addEventListener('input', () => {
            def.editedValue = textarea.value;
            if (!focused) autoResizeTextarea(textarea);
            syncCardState();
        });

        revertBtn.addEventListener('click', () => {
            def.editedValue = def.originalValue;
            textarea.value = def.originalValue;
            if (!focused) autoResizeTextarea(textarea);
            syncCardState();
        });

        card.classList.toggle('st-pve-dirty', def.editedValue !== def.originalValue);
        card.appendChild(textarea);

        if (!focused) {
            requestAnimationFrame(() => autoResizeTextarea(textarea));
        }

        return { card, textarea };
    };

    if (focusedGroup && focusedDef) {
        const focusHeader = document.createElement('div');
        focusHeader.className = 'st-pve-focus-header';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'st-pve-group-title-wrap';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'menu_button st-pve-copy-btn';
        backBtn.innerHTML = '<i class="fa-solid fa-arrow-left"></i> All Variables';
        backBtn.addEventListener('click', () => {
            focusedBindingId = null;
            renderPanel(groups, varNames, true);
        });
        titleWrap.appendChild(backBtn);

        const varTitle = document.createElement('code');
        varTitle.className = 'st-pve-var-name';
        varTitle.textContent = `{{getvar::${focusedGroup.varName}}}`;
        titleWrap.appendChild(varTitle);

        if (focusedGroup.isNested && focusedGroup.referencedBy?.length) {
            const nestedPill = document.createElement('span');
            nestedPill.className = 'st-pve-pill st-pve-pill-nested';
            nestedPill.textContent = `Nested in: ${focusedGroup.referencedBy.join(', ')}`;
            titleWrap.appendChild(nestedPill);
        }

        focusHeader.appendChild(titleWrap);
        body.appendChild(focusHeader);

        const { card, textarea } = createBindingCard(focusedDef, { focused: true });
        body.appendChild(card);
        requestAnimationFrame(() => textarea.focus());
        updateDirtyUi();
        return;
    }

    for (const group of groups) {
        const groupEl = document.createElement('div');
        groupEl.className = 'st-pve-group';
        if (group.isNested) groupEl.classList.add('st-pve-nested');

        const headerEl = document.createElement('div');
        headerEl.className = 'st-pve-group-header';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'st-pve-group-title-wrap';

        const varTitle = document.createElement('code');
        varTitle.className = 'st-pve-var-name';
        varTitle.textContent = `{{getvar::${group.varName}}}`;
        titleWrap.appendChild(varTitle);

        if (group.isNested && group.referencedBy?.length) {
            const nestedPill = document.createElement('span');
            nestedPill.className = 'st-pve-pill st-pve-pill-nested';
            nestedPill.textContent = `Nested in: ${group.referencedBy.join(', ')}`;
            titleWrap.appendChild(nestedPill);
        }

        headerEl.appendChild(titleWrap);

        const countBadge = document.createElement('span');
        countBadge.className = 'st-pve-count';
        countBadge.textContent = group.definitions.length === 0
            ? 'No setvar/addvar found'
            : `${group.definitions.length} definition${group.definitions.length > 1 ? 's' : ''}`;
        if (group.definitions.length === 0) {
            countBadge.classList.add('st-pve-missing');
        }
        headerEl.appendChild(countBadge);
        groupEl.appendChild(headerEl);

        for (const def of group.definitions) {
            const { card } = createBindingCard(def);
            groupEl.appendChild(card);
        }

        body.appendChild(groupEl);
    }

    requestAnimationFrame(() => {
        body.scrollTop = prevScrollTop;
    });
    updateDirtyUi();
}

async function refreshPanel({ preserveUnsaved = true, forceRebuild = false } = {}) {
    injectExtensionSettingsStatus();
    const detected = findVisiblePromptEditor();

    if (!detected) {
        activeEditorEl = null;
        activeContainer = null;
        isPreviewOpen = false;
        focusedBindingId = null;
        lastPreviewSignature = '';
        lastCheckedEditor = null;
        lastCheckedText = '';
        currentPromptId = null;
        currentBindings = [];
        currentGroups = [];
        currentVarNames = [];
        renderPanel([], [], forceRebuild);
        return;
    }

    activeEditorEl = detected.editorEl;
    activeContainer = detected.container;
    const editorText = getEditorValue(activeEditorEl);
    lastCheckedEditor = activeEditorEl;
    lastCheckedText = editorText;

    const promptId = findPromptIdForEditor(activeEditorEl, activeContainer);
    const prevEdits = new Map();

    if (preserveUnsaved && promptId === currentPromptId) {
        for (const b of currentBindings) {
            if (b.editedValue !== b.originalValue) {
                prevEdits.set(b.id, b.editedValue);
            }
        }
    }

    currentPromptId = promptId;
    const { varNames, groups } = await resolveBindings(promptId, editorText);

    currentVarNames = varNames;
    currentGroups = groups;
    currentBindings = [];

    for (const g of groups) {
        for (const def of g.definitions) {
            if (prevEdits.has(def.id)) {
                def.editedValue = prevEdits.get(def.id);
            }
            currentBindings.push(def);
        }
    }

    renderPanel(groups, varNames, forceRebuild);
}

function scheduleScan(preserveUnsaved = true, delay = 140) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
        refreshPanel({ preserveUnsaved });
    }, delay);
}

function injectExtensionSettingsStatus() {
    if (document.getElementById(UI_IDS.settingsBlock)) return;
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) return;

    const settings = getSettings();
    const block = document.createElement('div');
    block.id = UI_IDS.settingsBlock;
    block.className = 'inline-drawer';
    block.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Prompt Variable Inline Editor</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <label class="checkbox_label">
                <input type="checkbox" id="${UI_IDS.forceToggle}" ${settings.forceShow ? 'checked' : ''} />
                <span>Always show "Upstream Vars" button (debug / custom UI fallback)</span>
            </label>
        </div>
    `;
    container.appendChild(block);

    document.getElementById(UI_IDS.forceToggle)?.addEventListener('change', (ev) => {
        getSettings().forceShow = Boolean(ev.target.checked);
        saveExtensionSettings();
        refreshPanel({ preserveUnsaved: true });
    });
}

function installGlobalHooks() {
    ensureFloatingUi();
    injectExtensionSettingsStatus();

    document.addEventListener('input', (ev) => {
        if (isSyncingFromPreview) return;
        const target = ev.target;
        if (
            target instanceof Element &&
            !target.closest(`#${UI_IDS.panel}`) &&
            !target.closest(`#${UI_IDS.previewOverlay}`)
        ) {
            if (target === activeEditorEl || !activeEditorEl) {
                scheduleScan(true, 160);
            }
        }
    }, true);

    document.addEventListener('keydown', (ev) => {
        if (!(ev.ctrlKey || ev.metaKey) || ev.key.toLowerCase() !== 'f') return;
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target?.closest(`#${UI_IDS.panel}`)) return;
        ev.preventDefault();
        isFindBarOpen = true;
        activeTab = 'vars';
        renderPanel(currentGroups, currentVarNames, true);
        requestAnimationFrame(() => {
            const input = document.getElementById(UI_IDS.findInput);
            input?.focus();
            input?.select();
        });
    }, true);

    document.addEventListener('click', (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (
            target &&
            (target.closest(`#${UI_IDS.panel}`) ||
                target.closest(`#${UI_IDS.bar}`) ||
                target.closest(`#${UI_IDS.previewOverlay}`))
        ) {
            return;
        }

        const btn = target ? target.closest('button, a') : null;
        if (!btn) {
            scheduleScan(true, 220);
            return;
        }

        const isVanillaSave = btn.id === 'completion_prompt_manager_popup_entry_form_save';
        const label = `${btn.getAttribute('title') || ''} ${btn.getAttribute('aria-label') || ''} ${btn.textContent || ''}`.toLowerCase();
        const hasSaveIcon = Boolean(btn.querySelector('.fa-save, .fa-floppy-disk, .lucide-save, [data-lucide="save"]'));
        const looksLikeSave = isVanillaSave || (activeEditorEl && (hasSaveIcon || /\bsave\b/.test(label)));

        if (looksLikeSave && getDirtyBindings().length > 0) {
            commitDirtyBindings({ saveSettings: !isVanillaSave, renderList: !isVanillaSave });
            currentBindings = [];
        }

        scheduleScan(true, 220);
    }, true);

    const domObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
            if (
                m.target instanceof Element &&
                (m.target.id === UI_IDS.panel ||
                    m.target.id === UI_IDS.bar ||
                    m.target.id === UI_IDS.previewOverlay ||
                    m.target.closest(`#${UI_IDS.panel}`) ||
                    m.target.closest(`#${UI_IDS.bar}`) ||
                    m.target.closest(`#${UI_IDS.previewOverlay}`))
            ) {
                continue;
            }
            scheduleScan(true, 220);
            break;
        }
    });
    domObserver.observe(document.body, { childList: true, subtree: true });

    // Light fallback poll: only refresh if editor presence or text changed
    setInterval(() => {
        if (document.hidden) return;
        const detected = findVisiblePromptEditor();
        const nextEl = detected ? detected.editorEl : null;
        const nextText = nextEl ? getEditorValue(nextEl) : '';
        if (nextEl !== lastCheckedEditor || nextText !== lastCheckedText) {
            refreshPanel({ preserveUnsaved: true });
        }
    }, 1000);

    console.log('[PromptVarEditor] Loaded');
    scheduleScan(false, 250);
}

(async function boot() {
    try {
        if (window.__TAURITAVERN__?.ready || window.__TAURITAVERN_MAIN_READY__) {
            await Promise.race([
                window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__,
                new Promise(resolve => setTimeout(resolve, 3000)),
            ]);
        }
    } catch {
        // Continue anyway
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', installGlobalHooks, { once: true });
    } else {
        installGlobalHooks();
    }
})();
