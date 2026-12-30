'use strict';

const EXTENSION_KEY = 'promptVarEditor';
const UI_IDS = {
    toggleBtn: 'st_pve_toggle_btn',
    panel: 'st_pve_panel',
    body: 'st_pve_body',
    applyBtn: 'st_pve_apply_btn',
    closeBtn: 'st_pve_close_btn',
    status: 'st_pve_status',
    settingsBlock: 'st_pve_ext_settings',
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
let activeTextarea = null;
let activeContainer = null;
let currentPromptId = null;
let currentBindings = [];
let scanTimer = null;

function getContext() {
    return typeof SillyTavern !== 'undefined' && SillyTavern.getContext
        ? SillyTavern.getContext()
        : null;
}

function getSettings() {
    const ctx = getContext();
    if (!ctx) return { expanded: false };
    if (!ctx.extensionSettings[EXTENSION_KEY]) {
        ctx.extensionSettings[EXTENSION_KEY] = { expanded: false };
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

function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

function setNativeTextareaValue(textarea, value) {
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

    function walk(start, end) {
        const macros = findBalancedMacros(text, start, end);
        for (const m of macros) {
            const seps = getTopLevelColonSeparators(text, m.innerStart, m.innerEnd, 1);
            let matched = false;

            if (seps.length >= 1) {
                const macroName = text.slice(m.innerStart, seps[0]).trim().toLowerCase();
                if (macroName === 'getvar') {
                    const varName = text.slice(seps[0] + 2, m.innerEnd).trim();
                    if (varName && !seen.has(varName)) {
                        seen.add(varName);
                        ordered.push(varName);
                    }
                    matched = true;
                }
            } else {
                const inner = text.slice(m.innerStart, m.innerEnd);
                const legacyMatch = inner.match(/^\s*getvar(?:\s*:\s*|\s+)(.+?)\s*$/is);
                if (legacyMatch) {
                    const varName = legacyMatch[1].trim();
                    if (varName && !seen.has(varName)) {
                        seen.add(varName);
                        ordered.push(varName);
                    }
                    matched = true;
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

    // 1. Vanilla visible textarea shortcut
    const vanilla = document.getElementById('completion_prompt_manager_popup_entry_form_prompt');
    if (vanilla && isElementVisible(vanilla)) {
        const container = vanilla.closest('#completion_prompt_manager_popup, form') || vanilla.parentElement;
        return { textarea: vanilla, container };
    }

    // 2. Scan visible textareas across custom UIs (React/Tauri/Astra/etc.)
    const candidates = Array.from(document.querySelectorAll('textarea'));
    let best = null;

    for (const ta of candidates) {
        if (EXCLUDED_TEXTAREA_IDS.has(ta.id)) continue;
        if (ta.closest(`#${UI_IDS.panel}`)) continue;
        if (!isElementVisible(ta)) continue;

        const rect = ta.getBoundingClientRect();
        if (rect.width < 180 || rect.height < 75) continue;

        let score = 0;
        const val = ta.value || '';

        if (promptContents.has(val)) score += 45;
        if (/\{\{\s*(?:getvar|setvar|addvar)\s*::/i.test(val)) score += 40;

        // Walk up a few ancestors to look for Prompt Editor context (Name/Role/Position/Triggers/Fields (JSON))
        let container = ta.parentElement;
        let matchedContainer = ta.parentElement;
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

            const inputs = container.querySelectorAll('input[type="text"], input:not([type])');
            for (const inp of inputs) {
                if (isElementVisible(inp) && promptNames.has((inp.value || '').trim())) {
                    score += 35;
                    matchedContainer = container;
                    break;
                }
            }
            if (score >= 70) break;
            container = container.parentElement;
        }

        if (score >= 40 && (!best || score > best.score)) {
            best = { textarea: ta, container: matchedContainer, score };
        }
    }

    return best ? { textarea: best.textarea, container: best.container } : null;
}

function findPromptIdForEditor(textarea, container) {
    const ctx = getContext();
    const prompts = ctx?.chatCompletionSettings?.prompts || [];
    if (!prompts.length) return null;

    if (textarea?.id === 'completion_prompt_manager_popup_entry_form_prompt') {
        const saveBtn = document.getElementById('completion_prompt_manager_popup_entry_form_save');
        if (saveBtn?.dataset?.pmPrompt) return saveBtn.dataset.pmPrompt;
    }

    // Walk up up to 8 ancestors looking for a visible <input> matching a prompt name
    let scope = container || textarea?.parentElement;
    for (let i = 0; i < 6 && scope && scope !== document.body; i++) {
        const inputs = scope.querySelectorAll('input[type="text"], input:not([type])');
        for (const inp of inputs) {
            if (!isElementVisible(inp)) continue;
            const nameVal = (inp.value || '').trim();
            if (!nameVal) continue;
            const matches = prompts.filter(p => (p?.name || '').trim() === nameVal);
            if (matches.length === 1) return matches[0].identifier;
            if (matches.length > 1) {
                const exact = matches.find(p => p.content === textarea.value);
                return (exact || matches[0]).identifier;
            }
        }
        scope = scope.parentElement;
    }

    // Fallback: match exact prompt content
    const contentMatch = prompts.find(p => p?.content && p.content === textarea.value);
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
    const varNames = extractGetVarNames(currentText);
    if (varNames.length === 0) {
        return { varNames: [], groups: [] };
    }

    const targetVarSet = new Set(varNames);
    const orderedPrompts = await getOrderedPrompts();
    const currentIndex = promptId ? orderedPrompts.findIndex(item => item.identifier === promptId) : -1;
    const upstreamPrompts = currentIndex >= 0 ? orderedPrompts.slice(0, currentIndex) : orderedPrompts;

    const defsByVar = new Map(varNames.map(name => [name, []]));

    for (const item of upstreamPrompts) {
        const content = item.prompt?.content;
        if (!content) continue;
        const assignments = extractVarAssignments(content, targetVarSet);
        assignments.forEach((a, idx) => {
            defsByVar.get(a.varName)?.push({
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
            });
        });
    }

    if (currentText) {
        const localAssignments = extractVarAssignments(currentText, targetVarSet);
        localAssignments.forEach((a, idx) => {
            defsByVar.get(a.varName)?.push({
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
            });
        });
    }

    for (const list of defsByVar.values()) {
        let lastSetvarIdx = -1;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].macroType === 'setvar') {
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
        varNames,
        groups: varNames.map(varName => ({
            varName,
            definitions: defsByVar.get(varName) || [],
        })),
    };
}

/* ---------------- Persistence ---------------- */

function getDirtyBindings() {
    return currentBindings.filter(b => b.editedValue !== b.originalValue);
}

function updateDirtyUi() {
    const dirtyCount = getDirtyBindings().length;
    const applyBtn = document.getElementById(UI_IDS.applyBtn);
    const statusEl = document.getElementById(UI_IDS.status);
    if (applyBtn) applyBtn.disabled = dirtyCount === 0;
    if (statusEl) {
        statusEl.textContent = dirtyCount > 0
            ? `${dirtyCount} unsaved var edit${dirtyCount > 1 ? 's' : ''}`
            : '';
    }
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
        if (activeTextarea && activeTextarea.isConnected) {
            setNativeTextareaValue(activeTextarea, applyEditsToText(activeTextarea.value, edits));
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

/* ---------------- Floating Overlay UI ---------------- */

function ensureFloatingUi() {
    if (document.getElementById(UI_IDS.toggleBtn)) return;

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.id = UI_IDS.toggleBtn;
    toggleBtn.className = 'st-pve-floating-toggle';
    toggleBtn.style.display = 'none';
    toggleBtn.title = 'Toggle inline editor for upstream {{setvar}} / {{addvar}} definitions';
    toggleBtn.innerHTML = '<i class="fa-solid fa-code-branch"></i> <span class="st-pve-toggle-label">Upstream Vars (0)</span>';

    toggleBtn.addEventListener('click', () => {
        const settings = getSettings();
        settings.expanded = !settings.expanded;
        saveExtensionSettings();
        refreshPanel({ preserveUnsaved: true });
    });

    const panel = document.createElement('div');
    panel.id = UI_IDS.panel;
    panel.className = 'st-pve-floating-panel';
    panel.style.display = 'none';

    const toolbar = document.createElement('div');
    toolbar.className = 'st-pve-toolbar';

    const toolbarTitle = document.createElement('span');
    toolbarTitle.className = 'st-pve-toolbar-title';
    toolbarTitle.textContent = 'Upstream Variable Definitions';
    toolbar.appendChild(toolbarTitle);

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
            await refreshPanel({ preserveUnsaved: false });
            if (typeof toastr !== 'undefined') {
                toastr.success(`Updated ${count} upstream variable definition${count > 1 ? 's' : ''}.`);
            }
        }
    });
    toolbarActions.appendChild(applyBtn);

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

    const body = document.createElement('div');
    body.id = UI_IDS.body;
    body.className = 'st-pve-body';
    panel.appendChild(body);

    document.body.appendChild(panel);
    document.body.appendChild(toggleBtn);
}

function autoResizeTextarea(el) {
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight + 2, 54), 240)}px`;
}

function renderPanel(groups, varNames) {
    ensureFloatingUi();
    const toggleBtn = document.getElementById(UI_IDS.toggleBtn);
    const panel = document.getElementById(UI_IDS.panel);
    const body = document.getElementById(UI_IDS.body);
    if (!toggleBtn || !panel || !body) return;

    if (!activeTextarea) {
        toggleBtn.style.display = 'none';
        panel.style.display = 'none';
        return;
    }

    const totalDefs = groups.reduce((acc, g) => acc + g.definitions.length, 0);
    const settings = getSettings();

    toggleBtn.style.display = 'inline-flex';
    toggleBtn.classList.toggle('st-pve-active', Boolean(settings.expanded));

    const labelSpan = toggleBtn.querySelector('.st-pve-toggle-label');
    if (labelSpan) {
        labelSpan.textContent = varNames.length > 0
            ? `Upstream Vars (${totalDefs}/${varNames.length})`
            : 'Upstream Vars (0)';
    }

    panel.style.display = settings.expanded ? 'flex' : 'none';
    if (!settings.expanded) return;

    body.innerHTML = '';

    if (varNames.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'st-pve-empty';
        empty.textContent = 'No {{getvar::...}} references found in this prompt.';
        body.appendChild(empty);
        updateDirtyUi();
        return;
    }

    for (const group of groups) {
        const groupEl = document.createElement('div');
        groupEl.className = 'st-pve-group';

        const headerEl = document.createElement('div');
        headerEl.className = 'st-pve-group-header';

        const varTitle = document.createElement('code');
        varTitle.className = 'st-pve-var-name';
        varTitle.textContent = `{{getvar::${group.varName}}}`;
        headerEl.appendChild(varTitle);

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
            const card = document.createElement('div');
            card.className = 'st-pve-card';
            if (def.overwritten) card.classList.add('st-pve-overwritten');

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

            const revertBtn = document.createElement('button');
            revertBtn.type = 'button';
            revertBtn.className = 'menu_button st-pve-revert-btn';
            revertBtn.title = 'Revert changes to this variable';
            revertBtn.innerHTML = '<i class="fa-solid fa-rotate-left"></i>';
            revertBtn.style.visibility = def.editedValue !== def.originalValue ? 'visible' : 'hidden';
            meta.appendChild(revertBtn);

            card.appendChild(meta);

            const textarea = document.createElement('textarea');
            textarea.className = 'text_pole st-pve-textarea';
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
                autoResizeTextarea(textarea);
                syncCardState();
            });

            revertBtn.addEventListener('click', () => {
                def.editedValue = def.originalValue;
                textarea.value = def.originalValue;
                autoResizeTextarea(textarea);
                syncCardState();
            });

            card.classList.toggle('st-pve-dirty', def.editedValue !== def.originalValue);
            card.appendChild(textarea);
            groupEl.appendChild(card);

            requestAnimationFrame(() => autoResizeTextarea(textarea));
        }

        body.appendChild(groupEl);
    }

    updateDirtyUi();
}

async function refreshPanel({ preserveUnsaved = true } = {}) {
    const detected = findVisiblePromptEditor();

    if (!detected) {
        activeTextarea = null;
        activeContainer = null;
        currentPromptId = null;
        currentBindings = [];
        renderPanel([], []);
        return;
    }

    activeTextarea = detected.textarea;
    activeContainer = detected.container;

    const promptId = findPromptIdForEditor(activeTextarea, activeContainer);
    const prevEdits = new Map();

    if (preserveUnsaved && promptId === currentPromptId) {
        for (const b of currentBindings) {
            if (b.editedValue !== b.originalValue) {
                prevEdits.set(b.id, b.editedValue);
            }
        }
    }

    currentPromptId = promptId;
    const { varNames, groups } = await resolveBindings(promptId, activeTextarea.value);

    currentBindings = [];
    for (const g of groups) {
        for (const def of g.definitions) {
            if (prevEdits.has(def.id)) {
                def.editedValue = prevEdits.get(def.id);
            }
            currentBindings.push(def);
        }
    }

    renderPanel(groups, varNames);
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

    const block = document.createElement('div');
    block.id = UI_IDS.settingsBlock;
    block.className = 'inline-drawer';
    block.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Prompt Variable Inline Editor</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <small>Active. When editing a prompt containing <code>{{getvar::...}}</code>, use the <b>Upstream Vars</b> button at the bottom of the screen to edit upstream <code>setvar</code> / <code>addvar</code> definitions.</small>
        </div>
    `;
    container.appendChild(block);
}

function installGlobalHooks() {
    ensureFloatingUi();
    injectExtensionSettingsStatus();

    // Update live when typing into the active prompt textarea
    document.addEventListener('input', (ev) => {
        const target = ev.target;
        if (target instanceof HTMLTextAreaElement && !target.closest(`#${UI_IDS.panel}`)) {
            if (target === activeTextarea || !activeTextarea) {
                scheduleScan(true, 160);
            }
        }
    }, true);

    // Commit upstream edits when clicking Save (vanilla or custom UI save button)
    document.addEventListener('click', (ev) => {
        const btn = ev.target instanceof Element ? ev.target.closest('button, a') : null;
        if (!btn || btn.closest(`#${UI_IDS.panel}`) || btn.id === UI_IDS.toggleBtn) {
            scheduleScan(true, 220);
            return;
        }

        const isVanillaSave = btn.id === 'completion_prompt_manager_popup_entry_form_save';
        const label = `${btn.getAttribute('title') || ''} ${btn.getAttribute('aria-label') || ''} ${btn.textContent || ''}`.toLowerCase();
        const hasSaveIcon = Boolean(btn.querySelector('.fa-save, .fa-floppy-disk, .lucide-save, [data-lucide="save"]'));
        const looksLikeSave = isVanillaSave || (activeTextarea && (hasSaveIcon || /\bsave\b/.test(label)));

        if (looksLikeSave && getDirtyBindings().length > 0) {
            commitDirtyBindings({ saveSettings: !isVanillaSave, renderList: !isVanillaSave });
            currentBindings = [];
        }

        scheduleScan(true, 220);
    }, true);

    // Detect SPA / React / modal transitions
    const domObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
            if (m.target instanceof Element && (m.target.id === UI_IDS.panel || m.target.closest(`#${UI_IDS.panel}`))) {
                continue;
            }
            scheduleScan(true, 180);
            break;
        }
    });
    domObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden'],
    });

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
