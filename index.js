'use strict';

const EXTENSION_KEY = 'promptVarEditor';
const UI_IDS = {
    toggleBtn: 'st_pve_toggle_btn',
    panel: 'st_pve_panel',
    body: 'st_pve_body',
    applyBtn: 'st_pve_apply_btn',
    status: 'st_pve_status',
};

let promptManagerRef = null;
let currentPromptId = null;
let currentBindings = [];
let refreshTimer = null;

function getContext() {
    return SillyTavern.getContext();
}

function getSettings() {
    const ctx = getContext();
    if (!ctx.extensionSettings[EXTENSION_KEY]) {
        ctx.extensionSettings[EXTENSION_KEY] = { expanded: false };
    }
    return ctx.extensionSettings[EXTENSION_KEY];
}

function saveExtensionSettings() {
    getContext().saveSettingsDebounced?.();
}

async function getPromptManager() {
    if (promptManagerRef) return promptManagerRef;
    try {
        const mod = await import('../../../openai.js');
        if (mod?.promptManager) {
            promptManagerRef = mod.promptManager;
            return promptManagerRef;
        }
    } catch {
        try {
            const mod = await import('/scripts/openai.js');
            if (mod?.promptManager) {
                promptManagerRef = mod.promptManager;
                return promptManagerRef;
            }
        } catch (err) {
            console.warn('[PromptVarEditor] Unable to import promptManager:', err);
        }
    }
    return null;
}

/**
 * Balanced-brace macro scanner.
 * Handles multi-line values, single `{` / `}`, and nested `{{...}}` macros.
 */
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
                const macroEnd = i;
                results.push({
                    start: macroStart,
                    end: macroEnd,
                    innerStart: macroStart + 2,
                    innerEnd: macroEnd - 2,
                });
            }
        } else {
            i++;
        }
    }

    return results;
}

/**
 * Splits top-level `::` separators inside a macro (ignoring `::` inside nested `{{...}}`).
 */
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

/**
 * Extracts all {{getvar::...}} variable names (including nested ones) in order of first appearance.
 */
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

/**
 * Extracts {{setvar::var::val}} and {{addvar::var::val}} definitions from a text block.
 * Recurses into non-assignment macros (e.g. {{if ...}}...{{/if}}), but keeps assignment spans non-overlapping.
 */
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

async function getOrderedPrompts() {
    const ctx = getContext();
    const settings = ctx.chatCompletionSettings;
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

    // Also detect any setvar/addvar defined earlier inside the current prompt itself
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

    // Mark earlier definitions overwritten by a later `setvar`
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

    const groups = varNames.map(varName => ({
        varName,
        definitions: defsByVar.get(varName) || [],
    }));

    return { varNames, groups };
}

function getDirtyBindings() {
    return currentBindings.filter(b => b.editedValue !== b.originalValue);
}

function updateDirtyUi() {
    const dirtyCount = getDirtyBindings().length;
    const applyBtn = document.getElementById(UI_IDS.applyBtn);
    const statusEl = document.getElementById(UI_IDS.status);
    if (applyBtn) {
        applyBtn.disabled = dirtyCount === 0;
    }
    if (statusEl) {
        statusEl.textContent = dirtyCount > 0 ? `${dirtyCount} unsaved var edit${dirtyCount > 1 ? 's' : ''}` : '';
    }
}

function autoResizeTextarea(el) {
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight + 2, 54), 260)}px`;
}

function applyEditsToText(sourceText, edits) {
    // Apply in descending offset order so earlier indices stay valid
    const sorted = [...edits].sort((a, b) => b.valueStart - a.valueStart);
    let updated = sourceText;
    for (const edit of sorted) {
        if (updated.slice(edit.valueStart, edit.valueEnd) !== edit.originalValue) {
            console.warn('[PromptVarEditor] Source text shifted unexpectedly; skipping edit for', edit.varName);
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
    const prompts = ctx.chatCompletionSettings?.prompts ?? pm?.serviceSettings?.prompts ?? [];

    const bySource = new Map();
    for (const binding of dirty) {
        const key = binding.isCurrentPrompt ? '__current__' : binding.sourcePromptId;
        if (!bySource.has(key)) bySource.set(key, []);
        bySource.get(key).push(binding);
    }

    let appliedCount = 0;

    // 1. Update current prompt textarea if any local setvar/addvar was edited
    if (bySource.has('__current__')) {
        const textarea = document.getElementById('completion_prompt_manager_popup_entry_form_prompt');
        if (textarea) {
            const edits = bySource.get('__current__');
            textarea.value = applyEditsToText(textarea.value, edits);
            appliedCount += edits.length;
        }
        bySource.delete('__current__');
    }

    // 2. Update upstream prompt objects
    for (const [sourceId, edits] of bySource.entries()) {
        const targetPrompt =
            pm?.getPromptById?.(sourceId) ||
            prompts.find(p => p.identifier === sourceId);

        if (!targetPrompt || typeof targetPrompt.content !== 'string') continue;

        targetPrompt.content = applyEditsToText(targetPrompt.content, edits);
        appliedCount += edits.length;

        if (pm?.tokenHandler?.getCounts) {
            const counts = pm.tokenHandler.getCounts();
            if (counts) counts[sourceId] = null;
        }
        if (pm?.updateQuickEdit && (sourceId === 'main' || sourceId === 'nsfw' || sourceId === 'jailbreak')) {
            pm.updateQuickEdit(sourceId, targetPrompt);
        }
    }

    if (appliedCount > 0 && saveSettings) {
        if (pm?.saveServiceSettings) {
            pm.saveServiceSettings();
        } else {
            ctx.saveSettingsDebounced?.();
        }
    }

    if (appliedCount > 0 && renderList && pm?.renderDebounced) {
        pm.renderDebounced();
    }

    return appliedCount;
}

function renderPanel(groups, varNames) {
    const toggleBtn = document.getElementById(UI_IDS.toggleBtn);
    const panel = document.getElementById(UI_IDS.panel);
    const body = document.getElementById(UI_IDS.body);
    if (!toggleBtn || !panel || !body) return;

    const totalDefs = groups.reduce((acc, g) => acc + g.definitions.length, 0);
    const settings = getSettings();

    const labelSpan = toggleBtn.querySelector('.st-pve-toggle-label');
    if (labelSpan) {
        labelSpan.textContent = varNames.length > 0
            ? `Upstream Vars (${totalDefs}/${varNames.length})`
            : 'Upstream Vars (0)';
    }

    toggleBtn.classList.toggle('st-pve-active', Boolean(settings.expanded));
    panel.style.display = settings.expanded ? 'flex' : 'none';

    if (!settings.expanded) {
        return;
    }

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
            revertBtn.style.visibility = 'hidden';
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

            card.appendChild(textarea);
            groupEl.appendChild(card);

            requestAnimationFrame(() => autoResizeTextarea(textarea));
        }

        body.appendChild(groupEl);
    }

    updateDirtyUi();
}

async function refreshPanel({ preserveUnsaved = true } = {}) {
    const promptTextarea = document.getElementById('completion_prompt_manager_popup_entry_form_prompt');
    const saveBtn = document.getElementById('completion_prompt_manager_popup_entry_form_save');
    if (!promptTextarea || !saveBtn) return;

    const promptId = saveBtn.dataset.pmPrompt || null;
    const prevEdits = new Map();

    if (preserveUnsaved && promptId === currentPromptId) {
        for (const b of currentBindings) {
            if (b.editedValue !== b.originalValue) {
                prevEdits.set(b.id, b.editedValue);
            }
        }
    }

    currentPromptId = promptId;
    const { varNames, groups } = await resolveBindings(promptId, promptTextarea.value);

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

function scheduleRefresh(preserveUnsaved = true) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshPanel({ preserveUnsaved });
    }, 150);
}

function injectUi() {
    const promptTextarea = document.getElementById('completion_prompt_manager_popup_entry_form_prompt');
    const saveBtn = document.getElementById('completion_prompt_manager_popup_entry_form_save');
    const closeBtn = document.getElementById('completion_prompt_manager_popup_entry_form_close');
    const resetBtn = document.getElementById('completion_prompt_manager_popup_entry_form_reset');
    const popup = document.getElementById('completion_prompt_manager_popup');

    if (!promptTextarea || !saveBtn || !popup) return false;
    if (document.getElementById(UI_IDS.toggleBtn)) return true;

    const control = promptTextarea.closest('.completion_prompt_manager_popup_entry_form_control');
    const header = control?.querySelector('.completion_prompt_manager_popup_header');
    if (!control || !header) return false;

    // 1. Toggle Button in header
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.id = UI_IDS.toggleBtn;
    toggleBtn.className = 'menu_button st-pve-toggle-btn';
    toggleBtn.title = 'Toggle inline editor for upstream {{setvar}} / {{addvar}} definitions';
    toggleBtn.innerHTML = '<i class="fa-solid fa-code-branch"></i> <span class="st-pve-toggle-label">Upstream Vars (0)</span>';

    toggleBtn.addEventListener('click', () => {
        const settings = getSettings();
        settings.expanded = !settings.expanded;
        saveExtensionSettings();
        refreshPanel({ preserveUnsaved: true });
    });

    header.appendChild(toggleBtn);

    // 2. Inline Variable Panel above the prompt textarea
    const panel = document.createElement('div');
    panel.id = UI_IDS.panel;
    panel.className = 'st-pve-panel';
    panel.style.display = 'none';

    const toolbar = document.createElement('div');
    toolbar.className = 'st-pve-toolbar';

    const toolbarTitle = document.createElement('span');
    toolbarTitle.className = 'st-pve-toolbar-title';
    toolbarTitle.textContent = 'Referenced Upstream Variable Definitions';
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

    toolbar.appendChild(toolbarActions);
    panel.appendChild(toolbar);

    const body = document.createElement('div');
    body.id = UI_IDS.body;
    body.className = 'st-pve-body';
    panel.appendChild(body);

    control.insertBefore(panel, promptTextarea);

    // 3. Event & DOM Observers
    promptTextarea.addEventListener('input', () => scheduleRefresh(true));

    // Commit upstream edits in capture phase BEFORE PromptManager.handleSavePrompt runs
    saveBtn.addEventListener('click', () => {
        commitDirtyBindings({ saveSettings: false, renderList: false });
        currentBindings = [];
    }, true);

    closeBtn?.addEventListener('click', () => {
        currentBindings = [];
        currentPromptId = null;
    });

    resetBtn?.addEventListener('click', () => {
        setTimeout(() => refreshPanel({ preserveUnsaved: true }), 50);
    });

    // Detect when PromptManager loads a prompt into the edit form
    const saveAttrObserver = new MutationObserver(() => {
        refreshPanel({ preserveUnsaved: false });
    });
    saveAttrObserver.observe(saveBtn, { attributes: true, attributeFilter: ['data-pm-prompt'] });

    const popupObserver = new MutationObserver(() => {
        const isVisible = popup.style.display !== 'none' && getComputedStyle(popup).display !== 'none';
        if (isVisible) {
            refreshPanel({ preserveUnsaved: false });
        } else {
            currentBindings = [];
            currentPromptId = null;
        }
    });
    popupObserver.observe(popup, { attributes: true, attributeFilter: ['style', 'class'] });

    return true;
}

jQuery(async () => {
    if (!injectUi()) {
        const bootObserver = new MutationObserver(() => {
            if (injectUi()) {
                bootObserver.disconnect();
            }
        });
        bootObserver.observe(document.body, { childList: true, subtree: true });
    }
});
