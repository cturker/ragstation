import { adminAccessKeyUrl, adminCollectionAccessKeysUrl, adminCollectionSnippetsUrl, adminMutationRequest, apiRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { clearNode, copyToClipboard, createButton, createEl, formatCount, formatDateTime, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { elements, state } from "../state.js";

// ---- "Use in your app" tab: a client of the access keys API and of the generated code (snippets) API ----

const SNIPPET_LABEL_FALLBACK = "Code";

function canManageKeys() {
    return canAdminAction("manageAccessKeys");
}

function emptyUseInAppState(collectionId = null) {
    // mode "": the server's default (a written answer when a chat LLM is ready, else the passages).
    return { collectionId, keys: [], keysWarnings: [], snippets: null, keyId: "", kind: state.useInApp?.kind || "html-chatbot", mode: "" };
}

/** The key with its middle hidden, so a screen share does not show it whole. */
function maskKey(key) {
    return key.length > 16 ? `${key.slice(0, 8)}...${key.slice(-4)}` : key;
}

function renderList(listElement, items) {
    clearNode(listElement);
    items.forEach((text) => listElement.appendChild(createEl("li", "", text)));
    listElement.classList.toggle("hidden", items.length === 0);
}

/** Loads the tab for the open collection: its keys (admins), then the code. */
export async function loadUseInAppTab() {
    const collection = state.selectedCollection;
    if (!collection) return;
    if (state.useInApp.collectionId !== collection.id) {
        state.useInApp = emptyUseInAppState(collection.id);
        hideKeyForm();
    }
    const manage = canManageKeys();
    elements.useKeysRoleNote?.classList.toggle("hidden", manage);
    elements.btnUseKeyNew?.classList.toggle("hidden", !manage);
    if (manage) await loadAccessKeys();
    else renderAccessKeys();
    await loadSnippets();
}

async function loadAccessKeys() {
    const collectionId = state.useInApp.collectionId;
    try {
        const data = await apiRequest(adminCollectionAccessKeysUrl(collectionId));
        if (state.useInApp.collectionId !== collectionId) return;
        state.useInApp.keys = Array.isArray(data?.accessKeys) ? data.accessKeys : [];
        state.useInApp.keysWarnings = Array.isArray(data?.warnings) ? data.warnings : [];
        // Keep the chosen key if it still exists; otherwise the newest one goes into the code.
        if (!state.useInApp.keys.some((key) => key.id === state.useInApp.keyId)) {
            state.useInApp.keyId = state.useInApp.keys.at(-1)?.id || "";
        }
    } catch (error) {
        if (state.useInApp.collectionId !== collectionId) return;
        state.useInApp.keys = [];
        showErrorToast(error, "Could not load the access keys");
    }
    renderAccessKeys();
}

function renderAccessKeys() {
    const { keys, keysWarnings } = state.useInApp;
    const manage = canManageKeys();
    renderList(elements.useKeysWarnings, manage ? keysWarnings : []);
    clearNode(elements.useKeysList);
    if (manage && keys.length === 0) {
        elements.useKeysList.appendChild(createEl("p", "rounded-lg border border-dashed border-slate-200 bg-slate-50 p-3 text-sm text-slate-500", "No access key yet. Create one for each app or website that will use this collection."));
    }
    keys.forEach((key) => elements.useKeysList.appendChild(renderKeyItem(key)));
    renderKeyChoice();
}

function renderKeyItem(key) {
    const item = createEl("div", "rounded-lg border border-slate-200 bg-white p-3 space-y-2");
    const top = createEl("div", "flex flex-wrap items-center justify-between gap-2");
    top.appendChild(createEl("span", "text-sm font-bold text-slate-800", key.name));
    const actions = createEl("div", "flex flex-wrap gap-2");
    const small = "px-3 py-1 rounded-lg text-xs font-bold border border-slate-200 text-slate-700 hover:bg-slate-100";
    actions.appendChild(createButton("Copy key", small, () => copyText(key.key, "Access key copied.")));
    actions.appendChild(createButton("Edit", small, () => showKeyForm(key)));
    actions.appendChild(createButton("Delete", "px-3 py-1 rounded-lg text-xs font-bold text-red-600 hover:bg-red-50", () => deleteAccessKey(key)));
    top.appendChild(actions);
    item.appendChild(top);

    item.appendChild(createEl("code", "block font-mono text-xs text-slate-600", maskKey(key.key)));
    const websites = key.allowedOrigins.length > 0
        ? `Websites: ${key.allowedOrigins.join(", ")}`
        : "Websites: none (server-side apps only)";
    item.appendChild(createEl("p", "text-xs text-slate-600", websites));
    const limit = key.maxRequestsPerMinute > 0 ? `${formatCount(key.maxRequestsPerMinute)} requests per minute` : "No request limit of its own";
    const used = key.lastUsedAt ? `last used ${formatDateTime(key.lastUsedAt)}` : "not used yet";
    item.appendChild(createEl("p", "text-xs text-slate-500", `${limit} · ${used}`));
    return item;
}

function showKeyForm(key = null) {
    if (!elements.useKeyForm) return;
    elements.useKeyEditId.value = key?.id || "";
    elements.useKeyName.value = key?.name || "";
    elements.useKeyOrigins.value = key ? key.allowedOrigins.join("\n") : "";
    const serverLimit = state.serverInfo?.limits?.rateLimitPerMinute?.value;
    elements.useKeyLimit.value = key ? String(key.maxRequestsPerMinute) : (Number.isFinite(serverLimit) ? String(serverLimit) : "");
    elements.btnUseKeySave.textContent = key ? "Save key" : "Create key";
    elements.useKeyForm.classList.remove("hidden");
    elements.btnUseKeyNew?.classList.add("hidden");
    elements.useKeyName.focus();
}

function hideKeyForm() {
    elements.useKeyForm?.classList.add("hidden");
    if (canManageKeys()) elements.btnUseKeyNew?.classList.remove("hidden");
}

/** Lines (or commas) of the websites box; the server checks and normalizes them. */
function readOrigins() {
    return elements.useKeyOrigins.value.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
}

export async function saveAccessKey(event) {
    event?.preventDefault();
    const collectionId = state.useInApp.collectionId;
    if (!collectionId) return;
    const keyId = elements.useKeyEditId.value;
    const body = { name: elements.useKeyName.value.trim(), allowedOrigins: readOrigins() };
    if (elements.useKeyLimit.value !== "") body.maxRequestsPerMinute = Number(elements.useKeyLimit.value);
    try {
        setButtonLoading(elements.btnUseKeySave, true, "Saving...");
        const data = keyId
            ? await adminMutationRequest(adminAccessKeyUrl(keyId), { method: "PATCH", body: JSON.stringify(body) })
            : await adminMutationRequest(adminCollectionAccessKeysUrl(collectionId), { method: "POST", body: JSON.stringify(body) });
        if (data?.accessKey?.id) state.useInApp.keyId = data.accessKey.id;
        hideKeyForm();
        const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
        showToast(keyId ? "Access key saved." : "Access key created. The code below now uses it.", "success", warnings.length ? { issues: warnings.map((message) => ({ message })) } : {});
        await loadAccessKeys();
        await loadSnippets();
    } catch (error) {
        showErrorToast(error, "Could not save the access key");
    } finally {
        setButtonLoading(elements.btnUseKeySave, false);
    }
}

async function deleteAccessKey(key) {
    const confirmed = await confirmDialog({
        title: `Delete the access key "${key.name}"?`,
        message: "Apps and web pages that use it stop working at once. This cannot be undone.",
        confirmLabel: "Delete key",
        danger: true,
    });
    if (!confirmed) return;
    try {
        await adminMutationRequest(adminAccessKeyUrl(key.id), { method: "DELETE" });
        if (state.useInApp.keyId === key.id) state.useInApp.keyId = "";
        showToast("Access key deleted.", "success");
        await loadAccessKeys();
        await loadSnippets();
    } catch (error) {
        showErrorToast(error, "Could not delete the access key");
    }
}

function renderKeyChoice() {
    const select = elements.useCodeKey;
    if (!select) return;
    clearNode(select);
    const placeholder = createEl("option", "", "None: a YOUR_ACCESS_KEY placeholder");
    placeholder.value = "";
    select.appendChild(placeholder);
    state.useInApp.keys.forEach((key) => {
        const option = createEl("option", "", key.name);
        option.value = key.id;
        select.appendChild(option);
    });
    select.value = state.useInApp.keyId;
    select.disabled = state.useInApp.keys.length === 0;
}

async function loadSnippets() {
    const { collectionId, keyId, mode } = state.useInApp;
    if (!collectionId) return;
    const current = () => state.useInApp.collectionId === collectionId && state.useInApp.keyId === keyId && state.useInApp.mode === mode;
    try {
        const data = await apiRequest(adminCollectionSnippetsUrl(collectionId, keyId || undefined, mode || undefined));
        if (!current()) return;
        state.useInApp.snippets = data;
    } catch (error) {
        if (!current()) return;
        state.useInApp.snippets = null;
        showErrorToast(error, "Could not load the code");
    }
    renderSnippets();
}

function selectedSnippet() {
    const snippets = state.useInApp.snippets?.snippets || [];
    return snippets.find((snippet) => snippet.id === state.useInApp.kind) || snippets[0] || null;
}

function renderSnippets() {
    const data = state.useInApp.snippets;
    const kindSelect = elements.useCodeKind;
    clearNode(kindSelect);
    (data?.snippets || []).forEach((snippet) => {
        const option = createEl("option", "", snippet.title || SNIPPET_LABEL_FALLBACK);
        option.value = snippet.id;
        kindSelect.appendChild(option);
    });
    const snippet = selectedSnippet();
    if (snippet) kindSelect.value = snippet.id;
    renderModeChoice(data);

    const mode = data?.mode === "query" ? "It asks for a written answer (query)." : "It returns the matching passages (retrieve).";
    elements.useCodeDescription.textContent = snippet ? `${snippet.description} ${mode}` : "";
    renderList(elements.useCodeWarnings, (data?.warnings || []).map((warning) => warning.message));
    elements.useCodeBlock.textContent = snippet?.code || "";
    elements.btnUseCodeCopy.disabled = !snippet;
    elements.btnUseCodeDownload.classList.toggle("hidden", !snippet?.fileName);
    if (snippet?.fileName) elements.btnUseCodeDownload.textContent = `Download ${snippet.fileName}`;
}

/** Written answer (query) or passages only (retrieve); a written answer needs the tenant's chat LLM. */
function renderModeChoice(data) {
    const select = elements.useCodeMode;
    if (!select) return;
    clearNode(select);
    const query = createEl("option", "", data?.queryAvailable ? "Written answers" : "Written answers (needs a chat LLM)");
    query.value = "query";
    query.disabled = !data?.queryAvailable;
    const retrieve = createEl("option", "", "Passages only");
    retrieve.value = "retrieve";
    select.append(query, retrieve);
    select.value = data?.mode || "retrieve";
    select.disabled = !data;
}

async function copyText(text, message) {
    if (await copyToClipboard(text)) showToast(message, "success");
    else showToast("Could not copy: select the text and copy it by hand.", "error");
}

function downloadSnippet() {
    const snippet = selectedSnippet();
    if (!snippet?.fileName) return;
    const url = URL.createObjectURL(new Blob([snippet.code], { type: "text/plain;charset=utf-8" }));
    const link = createEl("a");
    link.href = url;
    link.download = snippet.fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function setupUseInAppTab() {
    elements.btnUseKeyNew?.addEventListener("click", () => showKeyForm());
    elements.btnUseKeyCancel?.addEventListener("click", hideKeyForm);
    elements.useKeyForm?.addEventListener("submit", saveAccessKey);
    elements.useCodeKey?.addEventListener("change", () => {
        state.useInApp.keyId = elements.useCodeKey.value;
        loadSnippets();
    });
    elements.useCodeMode?.addEventListener("change", () => {
        state.useInApp.mode = elements.useCodeMode.value;
        loadSnippets();
    });
    elements.useCodeKind?.addEventListener("change", () => {
        state.useInApp.kind = elements.useCodeKind.value;
        renderSnippets();
    });
    elements.btnUseCodeCopy?.addEventListener("click", () => {
        const snippet = selectedSnippet();
        if (snippet) copyText(snippet.code, `${snippet.title} code copied.`);
    });
    elements.btnUseCodeDownload?.addEventListener("click", downloadSnippet);
}
