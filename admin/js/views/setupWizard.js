import { adminMutationRequest, adminSetupWizardUrl, apiRequest, normalizeError } from "../api.js";
import { canAdminAction } from "../auth.js";
import { clearNode, createEl, setButtonLoading, showToast } from "../dom.js";
import { elements, state } from "../state.js";

// The one-time setup wizard after the first admin (GET/POST /v1/admin/setup-wizard): which of the vector databases
// installed on this server and which embedding model new collections use by default, and whether the sample
// collection is created with them. Everything it lists comes from the server, and only the server stores the choice,
// so the wizard shows once, in any browser; Settings changes the defaults later.

const STEPS = ["store", "model", "finish"];
const OPTION = "flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm hover:border-indigo-300";
const NOTE = "text-xs text-slate-500";

export function emptySetupWizardState() {
    return { data: null, step: 0, storeId: "", modelKey: "", createSample: false, finishing: false, onDone: null };
}

/** A model's key in the radio list: provider, service and model together. */
function modelKey(choice) {
    if (!choice?.provider || !choice?.model) return "";
    return `${choice.provider}|${choice.serviceId || ""}|${choice.model}`;
}

function selectedModel() {
    return (state.setupWizard.data?.embeddingModels || []).find((model) => modelKey(model) === state.setupWizard.modelKey) || null;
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
    const defaultKey = modelKey(data.defaults?.embedding);
    state.setupWizard = {
        ...emptySetupWizardState(),
        data: { ...data, embeddingModels: models, vectorStores: stores },
        storeId: stores.some((store) => store.id === data.defaults?.vectorStoreId) ? data.defaults.vectorStoreId : stores[0]?.id || "",
        modelKey: models.some((model) => modelKey(model) === defaultKey) ? defaultKey : modelKey(models[0]),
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
function radioOption({ name, id, value, checked, title, details, onSelect }) {
    const row = createEl("div", OPTION);
    const input = createEl("input", "mt-1 h-4 w-4");
    input.type = "radio";
    input.name = name;
    input.id = id;
    input.value = value;
    input.checked = checked;
    input.addEventListener("change", () => { if (input.checked) onSelect(value); });
    const label = createEl("label", "flex-1 cursor-pointer");
    label.htmlFor = id;
    label.appendChild(createEl("span", "block text-sm font-semibold text-slate-900 break-all-words", title));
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

function modelDetails(model) {
    if (model.provider === "builtin") {
        const size = Number.isFinite(model.approxDownloadMb) ? `about ${model.approxDownloadMb} MB` : "a download";
        return [
            { text: "Built in: runs inside the backend on the CPU; nothing leaves the server." },
            model.downloaded
                ? { text: "Downloaded already.", className: "text-xs text-emerald-700" }
                : { text: `Not downloaded yet: ${size}, downloaded at the first indexing.`, className: "text-xs text-amber-700" },
        ];
    }
    return [{ text: `Embedding service: ${model.serviceName || model.serviceId}` }];
}

function renderModels() {
    const list = clearNode(elements.setupWizardModels);
    if (!list) return;
    const data = state.setupWizard.data;
    (data?.embeddingModels || []).forEach((model, index) => {
        list.appendChild(radioOption({
            name: "setupWizardModel",
            id: `setupWizardModel-${index}`,
            value: modelKey(model),
            checked: modelKey(model) === state.setupWizard.modelKey,
            title: model.model,
            details: modelDetails(model),
            onSelect: (value) => { state.setupWizard.modelKey = value; },
        }));
    });
    (data?.embeddingServices || []).filter((service) => !service.reachable || service.authOk === false).forEach((service) => {
        list.appendChild(createEl("p", "text-xs text-amber-700", `${service.name} is not reachable right now${service.error ? ` (${service.error})` : ""}, so its models are not listed.`));
    });
    if ((data?.embeddingServices || []).length === 0) {
        list.appendChild(createEl("p", NOTE, "To choose a model of Ollama, OpenAI or another service, add it under Embedding services first (Later, then open the panel again), or change the default under Settings afterwards."));
    }
}

function renderFinish() {
    const summary = clearNode(elements.setupWizardSummary);
    if (summary) {
        const store = selectedStore();
        const model = selectedModel();
        [
            ["Vector database", store ? `${store.label || store.id} (${store.id})` : "-"],
            ["Embedding model", model ? `${model.model} (${model.provider === "builtin" ? "built in" : model.serviceName || model.serviceId})` : "-"],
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
                embedding: { provider: model.provider, model: model.model, ...(model.serviceId ? { serviceId: model.serviceId } : {}) },
                createSample: Boolean(elements.setupWizardSample?.checked),
            }),
        });
        closeSetupWizard();
        showToast(`Setup finished: new collections use ${store.label || store.id} and ${model.model}. ${describeSample(result?.sample)}`.trim(), "success");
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
