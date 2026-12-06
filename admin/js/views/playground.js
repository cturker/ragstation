import { apiStreamRequest, collectionQueryUrl, collectionRetrieveUrl, normalizeError } from "../api.js";
import { SLOW_SERVER_TEXT, appendJsonDetails, clearNode, createEl, createMetaItem, formatMetric, renderErrorBox, setButtonLoading, showToast, startSlowNotice } from "../dom.js";
import { elements, state } from "../state.js";
import { chatServiceName } from "./chatSettings.js";
import { providerName } from "./editor.js";
import { getCapabilityState, updatePlaygroundCapabilityState } from "./inspector.js";

export function setPlaygroundMode(mode) {
    state.playgroundMode = mode;
    elements.pgModeBtns.forEach((button) => {
        const active = button.dataset.mode === mode;
        button.classList.toggle("active", active);
        button.classList.toggle("bg-indigo-600", active);
        button.classList.toggle("text-white", active);
        button.classList.toggle("bg-slate-200", !active);
        button.classList.toggle("text-slate-600", !active);
        button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    // The number of results only applies to Retrieve.
    elements.pgKField?.classList.toggle("invisible", mode !== "retrieve");
    updatePlaygroundCapabilityState();
}

/** Text for the stage the server reports (stage events of retrieve/query); an unknown stage is shown as it is. */
const STAGE_TEXT = {
    embedding: "Embedding the question…",
    searching: "Searching the collection…",
    reranking: "Reranking the passages…",
    generation_queued: "Waiting for the chat LLM: other answers are being generated…",
    generating: "Generating the answer…",
};
const WAITING_TEXT = {
    indexing: "Waiting: the embedding model is busy indexing a collection…",
    other_requests: "Waiting for other requests to finish…",
    model_loading: "Waiting for the embedding model to load…",
};

export function describeStage(event) {
    if (!event?.stage) return "Processing...";
    if (event.stage === "generation_queued") return STAGE_TEXT.generation_queued;
    if (event.waitingFor && WAITING_TEXT[event.waitingFor]) return WAITING_TEXT[event.waitingFor];
    if (event.stage === "queued") return "Waiting in the queue…";
    return STAGE_TEXT[event.stage] || `Processing: ${event.stage}…`;
}

/** The server's timing breakdown (ms), in its order; fields the server leaves out are not shown. */
const TIMING_LABELS = [
    ["queueMs", "queue"],
    ["embeddingMs", "embedding"],
    ["searchMs", "vector search"],
    ["keywordSearchMs", "keyword search"],
    ["rerankMs", "rerank"],
    ["neighboursMs", "neighbours"],
    ["generationQueueMs", "chat queue"],
    ["generationMs", "generation"],
    ["totalMs", "total"],
];

export function formatTimings(timings) {
    if (!timings || typeof timings !== "object") return null;
    const parts = TIMING_LABELS
        .filter(([key]) => Number.isFinite(timings[key]))
        .map(([key, label]) => `${label} ${timings[key]} ms`);
    return parts.length > 0 ? parts.join(" · ") : null;
}

const RERANK_REASON_TEXT = {
    model_loading: "the reranker model is still loading",
    busy: "the reranker was busy",
    timeout: "the reranker took too long",
    failed: "the reranker failed",
};

/** "Reranked by <model>" or "Not reranked: <reason>" from the response's rerank block; null when the collection has no reranker. */
export function describeRerank(rerank) {
    if (!rerank || typeof rerank !== "object") return null;
    if (rerank.applied) return `Reranked by ${rerank.model} (${rerank.candidates} candidates)`;
    const reason = rerank.reason ? (RERANK_REASON_TEXT[rerank.reason] ?? rerank.reason) : "";
    return `Not reranked${reason ? `: ${reason}` : ""}`;
}

const KEYWORD_REASON_TEXT = {
    keyword_index_missing: "the keyword index is missing (re-index to build it)",
    no_terms: "the question has no searchable word",
    failed: "the keyword search failed",
};

/** "applied, N matches, weight W" or "not applied: <reason>" from the response's keyword block; null when the collection has no hybrid search. */
export function describeKeyword(keyword) {
    if (!keyword || typeof keyword !== "object") return null;
    if (keyword.applied) return `applied, ${keyword.matches} ${keyword.matches === 1 ? "match" : "matches"}, weight ${keyword.weight}`;
    const reason = keyword.reason ? (KEYWORD_REASON_TEXT[keyword.reason] ?? keyword.reason) : "";
    return `not applied${reason ? `: ${reason}` : ""}`;
}

/** "N added (W on each side)" or "not added: ..." from the response's neighbours block; null when the collection has them off. */
export function describeNeighbours(neighbours) {
    if (!neighbours || typeof neighbours !== "object") return null;
    if (neighbours.applied) return `${neighbours.added} chunks added (${neighbours.window} on each side)`;
    return "not added: the neighbouring chunks could not be loaded";
}

function appendTimings(meta, data) {
    const keyword = describeKeyword(data?.keyword);
    if (keyword) meta.appendChild(createMetaItem("Keyword search", keyword, "sm:col-span-2"));
    const rerank = describeRerank(data?.rerank);
    if (rerank) meta.appendChild(createMetaItem("Reranking", rerank, "sm:col-span-2"));
    const neighbours = describeNeighbours(data?.neighbours);
    if (neighbours) meta.appendChild(createMetaItem("Neighbouring passages", neighbours, "sm:col-span-2"));
    const text = formatTimings(data?.timings);
    if (text) meta.appendChild(createMetaItem("Timings", text, "sm:col-span-2"));
}

/** "page 3-4", "slide 7", "sheet Offices, rows 2-21", "section A > B": the location fields the API returned for a source. */
export function describeSourceLocation(source) {
    const parts = [];
    if (source.pageNumber) parts.push(source.pageEnd ? `pages ${source.pageNumber}-${source.pageEnd}` : `page ${source.pageNumber}`);
    if (source.slideNumber) parts.push(`slide ${source.slideNumber}`);
    if (source.sheet) parts.push(`sheet ${source.sheet}`);
    if (source.rowStart) parts.push(source.rowEnd && source.rowEnd !== source.rowStart ? `rows ${source.rowStart}-${source.rowEnd}` : `row ${source.rowStart}`);
    if (source.section) parts.push(`section ${source.section}`);
    return parts.join(", ");
}

/** The chunk number; with neighbouring passages also the chunk range of the context passage that holds it: "180 · in context 179–181". */
export function describeChunk(source) {
    if (Number.isFinite(source.contextChunkStart) && Number.isFinite(source.contextChunkEnd)) {
        return `${source.chunkIndex} · in context ${source.contextChunkStart}–${source.contextChunkEnd}`;
    }
    return source.chunkIndex;
}

export function renderSourceFields(source, index) {
    const details = createEl("details", "rounded-lg border border-slate-200 bg-white p-3");
    if (index === 0) details.open = true;
    const location = describeSourceLocation(source);
    const summaryParts = [
        source.sourcePath || source.documentId || `Source ${index + 1}`,
        location,
    ].filter(Boolean);
    const summary = createEl("summary", "cursor-pointer break-all-words text-sm font-semibold text-slate-700", summaryParts.join(" / "));
    details.appendChild(summary);

    const grid = createEl("div", "mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2");
    [
        ["Source path", source.sourcePath],
        ["Source type", source.sourceType],
        ["Location", location],
        ["Chunk", describeChunk(source)],
        ["Distance", formatMetric(source.distanceScore)],
        ["Keyword rank", source.keywordRank],
        ["Rerank score", formatMetric(source.rerankScore)],
    ].forEach(([label, value]) => {
        if (value !== undefined && value !== null && value !== "") grid.appendChild(createMetaItem(label, value));
    });
    details.appendChild(grid);

    if (source.content) {
        const preview = createEl("div", "mt-3 whitespace-pre-wrap break-all-words rounded bg-slate-50 p-3 text-xs leading-relaxed text-slate-600", source.content);
        details.appendChild(preview);
    }
    return details;
}

export function renderSourceList(parent, sources) {
    const list = Array.isArray(sources) ? sources : [];
    const section = createEl("div", "space-y-3");
    section.appendChild(createEl("h4", "text-sm font-bold text-slate-800", "Passages found"));
    section.appendChild(createEl("p", "text-xs text-slate-500",
        "The chunks the search returned for your question, best first, with their scores: the citations. Their neighbours are in the context passages below."));
    if (list.length === 0) {
        section.appendChild(createEl("p", "text-sm text-slate-500 italic", "No sources returned."));
        parent.appendChild(section);
        return;
    }
    list.forEach((source, index) => section.appendChild(renderSourceFields(source, index)));
    parent.appendChild(section);
}

/** "chunks 179–181", "chunk 180" or "" from a context passage's chunkStart / chunkEnd. */
function describeChunkRange(passage) {
    if (!Number.isFinite(passage.chunkStart) || !Number.isFinite(passage.chunkEnd)) return "";
    return passage.chunkStart === passage.chunkEnd
        ? `chunk ${passage.chunkStart}`
        : `chunks ${passage.chunkStart}–${passage.chunkEnd}`;
}

/** One context passage in the response: a found passage merged with its neighbouring chunks. */
export function renderContextPassage(passage, index) {
    const details = createEl("details", "rounded-lg border border-slate-200 bg-white p-3");
    const location = describeSourceLocation(passage);
    const place = [passage.sourcePath || passage.documentId || `Passage ${index + 1}`, location].filter(Boolean).join(" / ");
    const range = describeChunkRange(passage);
    details.appendChild(createEl("summary", "cursor-pointer break-all-words text-sm font-semibold text-slate-700", range ? `${place} · ${range}` : place));
    if (passage.content) {
        details.appendChild(createEl("div", "mt-3 whitespace-pre-wrap break-all-words rounded bg-slate-50 p-3 text-xs leading-relaxed text-slate-600", passage.content));
    }
    return details;
}

/**
 * The response's `context` (only when the collection has neighbouring passages and they were applied): context
 * passages — each one or more passages found merged with their neighbouring chunks. In Retrieve they are the
 * passages with their neighbours; in Query exactly what the chat model got. Nothing is added otherwise.
 */
export function renderContextSection(parent, data, title, explanation) {
    const passages = Array.isArray(data?.context) ? data.context : [];
    if (passages.length === 0) return;
    const chunks = passages.reduce((sum, passage) => (
        Number.isFinite(passage.chunkStart) && Number.isFinite(passage.chunkEnd) ? sum + passage.chunkEnd - passage.chunkStart + 1 : sum
    ), 0);
    const section = createEl("div", "space-y-3");
    section.appendChild(createEl("h4", "text-sm font-bold text-slate-800", title));
    section.appendChild(createEl("p", "text-xs text-slate-500",
        `${passages.length} ${passages.length === 1 ? "context passage" : "context passages"}, ${chunks} ${chunks === 1 ? "chunk" : "chunks"}. ${explanation}`));
    passages.forEach((passage, index) => section.appendChild(renderContextPassage(passage, index)));
    parent.appendChild(section);
}

// Passages the distance threshold removed: "0", "N (nearest X)", or "-" when the server did not report it.
function formatLeftOut(data) {
    const count = data?.thresholdLeftOut;
    if (typeof count !== "number") return "-";
    if (count === 0) return "0";
    return data?.nearestLeftOutDistance === undefined ? String(count) : `${count} (nearest ${formatMetric(data.nearestLeftOutDistance)})`;
}

export function renderRetrieveResult(data) {
    clearNode(elements.pgResult);
    const container = createEl("div", "space-y-4 font-sans");
    container.appendChild(createEl("h4", "text-sm font-bold text-slate-800", "Retrieve Result"));
    const meta = createEl("div", "grid grid-cols-1 gap-3 sm:grid-cols-2");
    meta.appendChild(createMetaItem("Question", data?.question || elements.pgQuestion.value.trim(), "sm:col-span-2"));
    meta.appendChild(createMetaItem("K", data?.k));
    meta.appendChild(createMetaItem("Source count", data?.sourceCount ?? data?.sources?.length ?? 0));
    meta.appendChild(createMetaItem("Threshold", formatMetric(data?.distanceScoreThreshold)));
    meta.appendChild(createMetaItem("Left out by threshold", formatLeftOut(data)));
    meta.appendChild(createMetaItem("Embedding", `${providerName(data?.embeddingProvider)}, ${data?.embeddingModel || "-"}`));
    meta.appendChild(createMetaItem("Collection", data?.collectionDisplayName || data?.collectionId || state.selectedCollection?.displayName));
    meta.appendChild(createMetaItem("Active version", data?.activeVersion));
    appendTimings(meta, data);
    container.appendChild(meta);
    renderSourceList(container, data?.sources);
    renderContextSection(container, data, "Context passages",
        "Each passage found, merged with the chunks just before and after it in the same file (the overlapping text written once). Give these, not the passages found, to your own language model.");
    appendJsonDetails(container, "Technical details (JSON)", data);
    elements.pgResult.appendChild(container);
}

export function renderQueryResult(data) {
    clearNode(elements.pgResult);
    const container = createEl("div", "space-y-4 font-sans");
    container.appendChild(createEl("h4", "text-sm font-bold text-slate-800", "Query Result"));
    const answer = createEl("div", "whitespace-pre-wrap break-all-words rounded-lg border border-indigo-100 bg-indigo-50 p-4 text-sm leading-relaxed text-slate-800", data?.answer || "No answer returned.");
    container.appendChild(answer);
    const meta = createEl("div", "grid grid-cols-1 gap-3 sm:grid-cols-2");
    meta.appendChild(createMetaItem("Threshold", formatMetric(data?.distanceScoreThreshold)));
    meta.appendChild(createMetaItem("Left out by threshold", formatLeftOut(data)));
    meta.appendChild(createMetaItem("Embedding", `${providerName(data?.embeddingProvider)}, ${data?.embeddingModel || "-"}`));
    meta.appendChild(createMetaItem("Chat model", data?.chatModel
        ? `${data.chatModel}${data.chatServiceId ? ` via ${chatServiceName(data.chatServiceId)}` : ""}`
        : "-"));
    meta.appendChild(createMetaItem("Collection", data?.collectionDisplayName || data?.collectionId || state.selectedCollection?.displayName));
    meta.appendChild(createMetaItem("Active version", data?.activeVersion));
    meta.appendChild(createMetaItem("Sources", data?.sources?.length ?? 0));
    appendTimings(meta, data);
    container.appendChild(meta);
    renderSourceList(container, data?.sources);
    renderContextSection(container, data, "Context sent to the model",
        "Each passage found, merged with the chunks just before and after it in the same file (the overlapping text written once). This is exactly the text the chat model read.");
    appendJsonDetails(container, "Technical details (JSON)", data);
    elements.pgResult.appendChild(container);
}

export function renderPlaygroundError(error) {
    clearNode(elements.pgResult);
    const status = normalizeError(error).status;
    // 422: the question ran but there was nothing to answer from; 503: a dependency is not available now.
    const title = status === 422 ? "No answer" : status === 503 ? "Not available right now" : "Request failed";
    renderErrorBox(elements.pgResult, error, title);
}

export async function runPlayground() {
    if (!state.selectedCollection) {
        showToast("Select a collection first.", "error");
        return;
    }

    const capability = getCapabilityState(state.playgroundMode);
    if (!capability.enabled) {
        showToast(capability.reason, "error");
        return;
    }

    const question = elements.pgQuestion.value.trim();
    if (!question) {
        showToast("Question is required.", "error");
        return;
    }

    const kValue = elements.pgK?.value.trim();
    const retrieveK = kValue ? Number(kValue) : undefined;

    clearNode(elements.pgResult);
    const processing = createEl("span", "text-slate-500 italic", "Processing...");
    elements.pgResult.appendChild(processing);
    setButtonLoading(elements.btnPgRun, true, "Running...");
    // The server says what it is doing (stage events); the generic notice is only for when it has said nothing yet.
    let stageSeen = false;
    const onStage = (event) => {
        stageSeen = true;
        processing.textContent = describeStage(event);
        // While an answer waits for the chat LLM, the server's own statement of that limit (the LLM runs outside
        // RAGStation; only RAGStation's queue is visible): GET /v1/admin/server-info -> generation.note.
        const note = state.serverInfo?.generation?.note;
        if (event?.stage === "generation_queued" && note && !processing.nextSibling) {
            processing.after(createEl("p", "mt-1 text-xs text-slate-500", note));
        }
    };
    const stopSlowNotice = startSlowNotice(() => {
        if (!stageSeen) processing.textContent = `Processing... ${SLOW_SERVER_TEXT}`;
    });

    try {
        if (state.playgroundMode === "retrieve") {
            const body = retrieveK ? { question, k: retrieveK } : { question };
            const data = await apiStreamRequest(collectionRetrieveUrl(state.selectedCollection), {
                method: "POST",
                body: JSON.stringify(body),
                onStage,
            });
            renderRetrieveResult(data);
        } else {
            const data = await apiStreamRequest(collectionQueryUrl(state.selectedCollection), {
                method: "POST",
                body: JSON.stringify({ question }),
                onStage,
            });
            renderQueryResult(data);
        }
    } catch (error) {
        renderPlaygroundError(error);
    } finally {
        stopSlowNotice();
        setButtonLoading(elements.btnPgRun, false);
        updatePlaygroundCapabilityState();
    }
}
