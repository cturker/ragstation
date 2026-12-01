import { adminMutationRequest, adminSetupWizardUrl, apiRequest, normalizeError } from "../api.js";
import { canAdminAction } from "../auth.js";
import { clearNode, createEl, setButtonLoading, showToast } from "../dom.js";
import {
    isChatModelSelectable,
    isSelectable,
    modelKey,
    nothingInstalled,
    preselectedChatModel,
    preselectedModelKey,
} from "../setupWizardModels.js";
import { elements, state } from "../state.js";

// The one-time setup wizard after the first admin (GET/POST /v1/admin/setup-wizard): which of the vector databases
// installed on this server and which embedding model new collections use by default, optionally which chat model of
// the server's Ollama writes the answers of Query, and whether the sample collection is created with them. Everything it lists comes from the server, and only the server stores the choice,
// so the wizard shows once, in any browser; Settings changes the defaults later.

const STEPS = ["store", "model", "answers", "finish"];
const OPTION = "flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm hover:border-indigo-300";
const OPTION_DISABLED = "flex items-start gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3";
const NOTE = "text-xs text-slate-500";
// The catalog's Turkish rating of a model (the server sends the key).
const TURKISH = {
    focused: { text: "Turkish: built for Turkish.", className: "text-xs text-emerald-700" },
    supported: { text: "Turkish: supported (a multilingual model)." },
    no: { text: "Turkish: not supported (an English model).", className: "text-xs text-amber-700" },
};

export function emptySetupWizardState() {
    return { data: null, step: 0, storeId: "", modelKey: "", chatModel: "", createSample: false, finishing: false, onDone: null };
}

function selectedModel() {
    return (state.setupWizard.data?.embeddingModels || [])
        .find((model) => isSelectable(model) && modelKey(model) === state.setupWizard.modelKey) || null;
}

/** The chosen chat model of the "Answers" step; null: no answers (search only). */
function selectedChatModel() {
    return (state.setupWizard.data?.chatModels || [])
        .find((model) => isChatModelSelectable(model) && model.model === state.setupWizard.chatModel) || null;
}

function selectedStore() {
    return (state.setupWizard.data?.vectorStores || []).find((store) => store.id === state.setupWizard.storeId) || null;
}

/**
 * Shows the wizard instead of the dashboard when the server says it is pending and this user may finish it
 * (manageSettings; the server checks it too). `onDone` runs after it was finished. True when it is shown.
 */
export async function openSetupWizardIfRequired(onDone) {
    if (!canAdminAction("manageSettings")) return false;
    let data;
    try {
        data = await apiRequest(adminSetupWizardUrl());
    } catch {
        // The dashboard works without it; the wizard shows again on the next sign-in or reload.
        return false;
    }
    if (!data?.required) return false;
    const models = Array.isArray(data.embeddingModels) ? data.embeddingModels : [];
    const stores = Array.isArray(data.vectorStores) ? data.vectorStores : [];
    const chatModels = Array.isArray(data.chatModels) ? data.chatModels : [];
    state.setupWizard = {
        ...emptySetupWizardState(),
        data: { ...data, embeddingModels: models, vectorStores: stores, chatModels },
        storeId: stores.some((store) => store.id === data.defaults?.vectorStoreId) ? data.defaults.vectorStoreId : stores[0]?.id || "",
        // A model that is on the server already comes first: nothing nobody chose is downloaded.
        modelKey: preselectedModelKey(models, data.defaults),
        // The first chat model that is pulled already, else "No answers": nothing nobody chose is downloaded.
        chatModel: preselectedChatModel(chatModels),
        createSample: Boolean(data.sample?.willCreate),
        onDone,
    };
    setWizardVisible(true);
    renderSetupWizard();
    return true;
}

export function closeSetupWizard() {
    setWizardVisible(false);
    state.setupWizard = emptySetupWizardState();
}

function setWizardVisible(visible) {
    elements.setupWizardShell?.classList.toggle("hidden", !visible);
    elements.dashboardShell?.classList.toggle("hidden", visible);
}

function showWizardError(message) {
    if (!elements.setupWizardError) return;
    elements.setupWizardError.textContent = message || "";
    elements.setupWizardError.classList.toggle("hidden", !message);
}

/** One radio option: the input and a label for it (never markup from data). */
function radioOption({ name, id, value, checked, title, details, onSelect, disabled = false }) {
    const row = createEl("div", disabled ? OPTION_DISABLED : OPTION);
    const input = createEl("input", "mt-1 h-4 w-4");
    input.type = "radio";
    input.name = name;
    input.id = id;
    input.value = value;
    input.checked = checked && !disabled;
    input.disabled = disabled;
    input.addEventListener("change", () => { if (input.checked) onSelect(value); });
    const label = createEl("label", disabled ? "flex-1 cursor-not-allowed" : "flex-1 cursor-pointer");
    label.htmlFor = id;
    label.appendChild(createEl("span", `block text-sm font-semibold break-all-words ${disabled ? "text-slate-500" : "text-slate-900"}`, title));
    details.filter(Boolean).forEach((line) => label.appendChild(createEl("span", `mt-0.5 block ${line.className || NOTE}`, line.text)));
    row.appendChild(input);
    row.appendChild(label);
    return row;
}

function renderStores() {
    const list = clearNode(elements.setupWizardStores);
    if (!list) return;
    const stores = state.setupWizard.data?.vectorStores || [];
    if (stores.length === 0) {
        list.appendChild(createEl("p", "text-sm text-rose-700", "The server lists no installed vector database."));
        return;
    }
    stores.forEach((store, index) => {
        const reach = store.reachable
            ? { text: `Reachable${Number.isFinite(store.latencyMs) ? ` (${store.latencyMs} ms)` : ""}${store.version ? `, version ${store.version}` : ""}`, className: "text-xs text-emerald-700" }
            : { text: `Not reachable right now${store.error ? `: ${String(store.error).replace(/[.\s]+$/, "")}` : ""}. It can still be the default.`, className: "text-xs text-amber-700" };
        list.appendChild(radioOption({
            name: "setupWizardStore",
            id: `setupWizardStore-${index}`,
            value: store.id,
            checked: store.id === state.setupWizard.storeId,
            title: store.label || store.id,
            details: [{ text: `id: ${store.id}` }, reach],
            onSelect: (value) => { state.setupWizard.storeId = value; },
        }));
    });
}

/** Size, vector length and longest text of a model, as far as the server knows them. */
function modelFacts(model) {
    const size = Number.isFinite(model.downloadMb) ? model.downloadMb : model.approxDownloadMb;
    const facts = [
        Number.isFinite(size) ? `${size} MB` : "",
        Number.isFinite(model.dimensions) ? `${model.dimensions} dimensions` : "",
        Number.isFinite(model.contextTokens) ? `texts up to ${model.contextTokens} tokens` : "",
    ].filter(Boolean);
    return facts.length > 0 ? { text: `${facts.join(", ")}.` } : null;
}

function downloadSize(model) {
    return Number.isFinite(model?.approxDownloadMb) ? `about ${model.approxDownloadMb} MB` : "the model";
}

function modelDetails(model) {
    const facts = [modelFacts(model), TURKISH[model.turkish] || null];
    if (model.provider === "builtin") {
        return [
            { text: "Built in: runs inside the backend on the CPU; nothing leaves the server." },
            ...facts,
            model.downloaded
                ? { text: "Downloaded already.", className: "text-xs text-emerald-700" }
                : { text: `Not downloaded yet: choosing it downloads ${downloadSize(model)} at the first indexing.`, className: "text-xs text-amber-700" },
        ];
    }
    if (model.source === "ollama" && model.installed === false) {
        return [
            ...facts,
            { text: "Not in Ollama yet. Run this on the server, then open this page again:", className: "text-xs text-amber-700" },
            { text: model.pullCommand || `ollama pull ${model.model}`, className: "font-mono text-xs text-slate-700" },
        ];
    }
    if (model.source === "ollama") {
        return [
            model.serviceId
                ? { text: `Ollama, embedding service: ${model.serviceName || model.serviceId}` }
                : { text: "Ollama: finishing the setup adds it as an embedding service." },
            ...facts,
        ];
    }
    return [{ text: `Embedding service: ${model.serviceName || model.serviceId}` }];
}

function modelTitle(model) {
    return model.label && model.label !== model.model ? `${model.label} (${model.model})` : model.model;
}

function renderModels() {
    const list = clearNode(elements.setupWizardModels);
    if (!list) return;
    const data = state.setupWizard.data;
    if (nothingInstalled(data?.embeddingModels)) {
        const builtin = (data?.embeddingModels || []).find((model) => model.provider === "builtin");
        list.appendChild(createEl("p", "text-xs text-amber-700", `No embedding model is on this server yet. The built-in model is preselected: it downloads ${downloadSize(builtin)} the first time documents are indexed.`));
    }
    (data?.embeddingModels || []).forEach((model, index) => {
        list.appendChild(radioOption({
            name: "setupWizardModel",
            id: `setupWizardModel-${index}`,
            value: modelKey(model),
            checked: modelKey(model) === state.setupWizard.modelKey,
            title: modelTitle(model),
            details: modelDetails(model),
            onSelect: (value) => { state.setupWizard.modelKey = value; },
            disabled: !isSelectable(model),
        }));
    });
    if (data?.ollama?.note) list.appendChild(createEl("p", "text-xs text-amber-700", data.ollama.note));
    (data?.embeddingServices || []).filter((service) => !service.reachable || service.authOk === false).forEach((service) => {
        list.appendChild(createEl("p", "text-xs text-amber-700", `${service.name} is not reachable right now${service.error ? ` (${service.error})` : ""}, so its models are not listed.`));
    });
    if ((data?.embeddingServices || []).length === 0 && !data?.ollama?.configured) {
        list.appendChild(createEl("p", NOTE, "To choose a model of Ollama, OpenAI or another service, add it under Embedding services first (Later, then open the panel again), or change the default under Settings afterwards."));
    }
}

function megabytes(value) {
    return value >= 1000 ? `${(value / 1000).toFixed(1)} GB` : `${value} MB`;
}

/** The "Answers (optional)" step: the chat models of the server's Ollama, and "No answers (search only)". */
function renderAnswers() {
    const list = clearNode(elements.setupWizardChatModels);
    if (!list) return;
    const data = state.setupWizard.data;
    const models = data?.chatModels || [];
    const chosen = selectedChatModel();
    const onSelect = (value) => { state.setupWizard.chatModel = value; };
    models.forEach((model, index) => {
        const installed = isChatModelSelectable(model);
        const size = Number.isFinite(model.downloadMb) ? ` (a ${megabytes(model.downloadMb)} download)` : "";
        list.appendChild(radioOption({
            name: "setupWizardChatModel",
            id: `setupWizardChatModel-${index}`,
            value: model.model,
            checked: chosen?.model === model.model,
            title: model.label && model.label !== model.model ? `${model.label} (${model.model})` : model.model,
            details: [
                installed
                    ? { text: "In Ollama on this server: nothing to download.", className: "text-xs text-emerald-700" }
                    : { text: `Not pulled yet${size}. To use it, run on the server: ${model.pullCommand || `ollama pull ${model.model}`}`, className: "text-xs text-amber-700" },
                model.note ? { text: model.note } : null,
            ],
            onSelect,
            disabled: !installed,
        }));
    });
    list.appendChild(radioOption({
        name: "setupWizardChatModel",
        id: "setupWizardChatModel-none",
        value: "",
        checked: !chosen,
        title: "No answers (search only)",
        details: [{ text: "Search works without a chat model. Add one later under Chat services." }],
        onSelect,
    }));
    if (!data?.ollama?.configured) {
        list.appendChild(createEl("p", NOTE, "This server has no Ollama address (RAG_OLLAMA_URL), so no chat model is offered here. To get answers, add a chat service (Ollama, OpenAI or another one) under Chat services afterwards."));
    } else if (data.ollama.reachable === false) {
        list.appendChild(createEl("p", "text-xs text-amber-700", "Ollama does not answer right now, so no chat model can be chosen here. Add one later under Chat services."));
    } else if (!models.some(isChatModelSelectable)) {
        list.appendChild(createEl("p", NOTE, "No chat model is pulled into Ollama yet. Pull one on the server and open the panel again (Later), or choose a model under Chat services afterwards."));
    }
}

function renderFinish() {
    const summary = clearNode(elements.setupWizardSummary);
    if (summary) {
        const store = selectedStore();
        const model = selectedModel();
        const chat = selectedChatModel();
        [
            ["Vector database", store ? `${store.label || store.id} (${store.id})` : "-"],
            ["Embedding model", model ? `${model.model} (${model.provider === "builtin" ? "built in" : model.serviceName || model.serviceId})` : "-"],
            ["Answers", chat ? `${chat.model} (Ollama)` : "No answers (search only)"],
        ].forEach(([term, value]) => {
            summary.appendChild(createEl("dt", "text-xs font-semibold uppercase tracking-wider text-slate-500", term));
            summary.appendChild(createEl("dd", "mb-2 text-sm text-slate-900 break-all-words", value));
        });
    }
    const sample = state.setupWizard.data?.sample;
    if (elements.setupWizardSample) {
        elements.setupWizardSample.checked = state.setupWizard.createSample;
        elements.setupWizardSample.disabled = !sample?.willCreate;
    }
    if (elements.setupWizardSampleNote) {
        elements.setupWizardSampleNote.textContent = sample?.willCreate
            ? `"${sample.name}": a few documents about RAGStation, indexed with these defaults, so you can try a search right away. Delete it any time.`
            : "The sample collection is not offered here: this server has collections already, has no sample documents, or it is turned off.";
    }
}

export function renderSetupWizard() {
    const wizard = state.setupWizard;
    if (!wizard.data) return;
    const step = STEPS[wizard.step] || STEPS[0];
    elements.setupWizardStepStore?.classList.toggle("hidden", step !== "store");
    elements.setupWizardStepModel?.classList.toggle("hidden", step !== "model");
    elements.setupWizardStepAnswers?.classList.toggle("hidden", step !== "answers");
    elements.setupWizardStepFinish?.classList.toggle("hidden", step !== "finish");
    elements.setupWizardBack?.classList.toggle("invisible", wizard.step === 0);
    elements.setupWizardNext?.classList.toggle("hidden", step === "finish");
    elements.setupWizardFinish?.classList.toggle("hidden", step !== "finish");
    elements.setupWizardSteps?.querySelectorAll("[data-step]").forEach((item) => {
        const active = item.dataset.step === step;
        item.classList.toggle("font-semibold", active);
        item.classList.toggle("text-indigo-700", active);
        if (active) item.setAttribute("aria-current", "step");
        else item.removeAttribute("aria-current");
    });
    if (step === "store") renderStores();
    if (step === "model") renderModels();
    if (step === "answers") renderAnswers();
    if (step === "finish") renderFinish();
}

function goToStep(next) {
    const wizard = state.setupWizard;
    if (next > wizard.step) {
        if (STEPS[wizard.step] === "store" && !selectedStore()) {
            showWizardError("Choose a vector database.");
            return;
        }
        if (STEPS[wizard.step] === "model" && !selectedModel()) {
            showWizardError("Choose an embedding model.");
            return;
        }
    }
    showWizardError("");
    wizard.step = Math.max(0, Math.min(STEPS.length - 1, next));
    renderSetupWizard();
}

function describeSample(sample) {
    switch (sample?.status) {
    case "created-and-indexing":
        return "The sample collection is being indexed.";
    case "created-not-indexed":
        return `The sample collection was created but not indexed: ${sample.reason}`;
    case "failed":
        return `The sample collection could not be created: ${sample.reason}`;
    default:
        return "";
    }
}

async function finishSetupWizard(event) {
    event?.preventDefault?.();
    const wizard = state.setupWizard;
    if (wizard.finishing) return;
    const store = selectedStore();
    const model = selectedModel();
    const chat = selectedChatModel();
    if (!store || !model) {
        showWizardError("Choose a vector database and an embedding model.");
        return;
    }
    wizard.finishing = true;
    showWizardError("");
    setButtonLoading(elements.setupWizardFinish, true, "Finishing...");
    const onDone = wizard.onDone;
    try {
        const result = await adminMutationRequest(adminSetupWizardUrl(), {
            method: "POST",
            body: JSON.stringify({
                vectorStoreId: store.id,
                // An Ollama model without a service yet: the server finds or adds the service of its Ollama.
                embedding: {
                    provider: model.provider,
                    model: model.model,
                    ...(model.serviceId ? { serviceId: model.serviceId } : model.source === "ollama" ? { source: "ollama" } : {}),
                },
                // No chat model: search only. The server adds the chat service of its Ollama when there is none.
                chat: chat ? { model: chat.model, source: "ollama" } : null,
                createSample: Boolean(elements.setupWizardSample?.checked),
            }),
        });
        closeSetupWizard();
        showToast(`Setup finished: new collections use ${store.label || store.id} and ${model.model}${result?.chat ? `; answers are written by ${result.chat.model}` : ""}. ${describeSample(result?.sample)}`.trim(), "success");
        onDone?.(result);
    } catch (error) {
        const normalized = normalizeError(error);
        if (normalized.code === "SETUP_DONE") {
            // Another admin finished it meanwhile: the dashboard, with their choice.
            closeSetupWizard();
            showToast("The setup was finished by another admin meanwhile. The defaults are under Settings.", "info");
            onDone?.(null);
            return;
        }
        if (!normalized.sessionExpired) showWizardError(normalized.message);
    } finally {
        wizard.finishing = false;
        setButtonLoading(elements.setupWizardFinish, false, "Finish setup");
    }
}

export function bindSetupWizardEvents() {
    elements.setupWizardLater?.addEventListener("click", () => {
        // Nothing is saved: the server keeps the wizard pending, so it shows again on the next sign-in or reload.
        closeSetupWizard();
        showToast("Setup postponed: it shows again the next time you open the panel. Until then new collections use the built-in model.", "info");
    });
    elements.setupWizardBack?.addEventListener("click", () => goToStep(state.setupWizard.step - 1));
    elements.setupWizardNext?.addEventListener("click", () => goToStep(state.setupWizard.step + 1));
    elements.setupWizardSample?.addEventListener("change", () => { state.setupWizard.createSample = elements.setupWizardSample.checked; });
    elements.setupWizardForm?.addEventListener("submit", (event) => { void finishSetupWizard(event); });
}
