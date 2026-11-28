/**
 * What the load right now means, in plain words: GET /v1/admin/runtime (a snapshot) and the settings
 * (GET /v1/admin/settings, as { key: value }) in, one sentence per bottleneck out. A hint appears only while its
 * condition holds, and it says where the setting behind it is changed: a service's maxParallelRequests under
 * Embedding / Chat services, a server setting under Settings, the CPU threads in .env (a machine setting). No imports:
 * pure, so it is tested without a browser.
 */

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * @param {object | null | undefined} runtime GET /v1/admin/runtime
 * @param {Record<string, unknown> | null | undefined} settings GET /v1/admin/settings values by key
 * @param {{ embedding?: (id: string) => string, chat?: (id: string) => string }} [names] service id -> display name
 * @returns {string[]} hints, most urgent first; empty when nothing waits
 */
export function loadHints(runtime, settings, names = {}) {
    if (!runtime) return [];
    const embeddingName = names.embedding ?? ((id) => id);
    const chatName = names.chat ?? ((id) => id);
    const hints = [];
    const queues = Array.isArray(runtime.embeddingQueues) ? runtime.embeddingQueues : [];

    // Answers waiting for a chat service: the only queue that ends requests with 503 on its own.
    const generation = Array.isArray(runtime.generation) ? runtime.generation : [];
    generation.forEach((entry) => {
        const waiting = entry.waiting ?? 0;
        if (waiting <= 0) return;
        const serviceId = entry.target?.serviceId ?? null;
        const timeout = settings?.queueTimeoutMs;
        const timeoutText = typeof timeout === "number" ? ` Waits longer than ${Math.round(timeout / 1000)} s end with 503 (Settings > Load).` : "";
        const fix = "If the LLM server handles more requests in parallel, raise its maxParallelRequests in Chat services.";
        const name = serviceId ? chatName(serviceId) : "-";
        hints.push(`${plural(waiting, "answer")} ${waiting === 1 ? "is" : "are"} waiting for chat service ${name} (${entry.maxParallelRequests ?? "-"} at once).${timeoutText} ${fix}`);
    });

    // Built-in models: loading, or searches waiting behind index batches.
    queues.filter((queue) => queue.target?.provider === "builtin").forEach((queue) => {
        const model = queue.target?.model ?? "-";
        if (queue.state === "loading") {
            hints.push(`The built-in model ${model} is loading (the first start downloads it). Searches and indexing wait until it is ready.`);
            return;
        }
        if ((queue.queued?.query ?? 0) > 0 && queue.busyWith === "document") {
            hints.push(
                `Searches are waiting for index batches on the built-in model ${model}. Each waits for at most one batch, `
                + `but searches stay slower while indexing runs. More CPU threads make both faster: RAG_EMBEDDING_BUILTIN_THREADS in .env (a machine setting, needs a restart).`,
            );
        }
    });

    // External embedding services: every index call slot in use and batches waiting. The slots belong to the service,
    // shared by all its models, so the queues of one service are added up.
    const services = new Map();
    queues.filter((queue) => queue.target?.provider !== "builtin" && queue.target?.serviceId).forEach((queue) => {
        const id = queue.target.serviceId;
        const entry = services.get(id) ?? { inFlight: 0, queued: 0, max: queue.maxParallelRequests ?? 0 };
        entry.inFlight += queue.inFlight?.document ?? 0;
        entry.queued += queue.queued?.document ?? 0;
        services.set(id, entry);
    });
    services.forEach((entry, id) => {
        if (entry.max <= 0 || entry.inFlight < entry.max || entry.queued <= 0) return;
        const fix = "If the service handles more calls at once, raise its maxParallelRequests in Embedding services.";
        hints.push(
            `All ${plural(entry.max, "index call slot")} of embedding service ${embeddingName(id)} are in use and batches are waiting. `
            + `Searches are not affected; they use their own call. ${fix}`,
        );
    });

    // Index jobs waiting for a free slot.
    const jobs = runtime.indexJobs;
    const limit = jobs?.maxConcurrent;
    if (jobs && (jobs.queued ?? 0) > 0 && typeof limit === "number" && (jobs.running ?? 0) >= limit) {
        hints.push(
            `${plural(jobs.queued, "index job")} ${jobs.queued === 1 ? "is" : "are"} waiting for a free slot (limit ${limit}, Settings > Load > Index jobs at once). `
            + "A higher limit starts more jobs at once, but jobs on the built-in model share one model and do not finish sooner.",
        );
    }

    return hints;
}

/** Shown when no hint applies. */
export const NO_LOAD_HINTS = "Nothing is waiting right now.";
