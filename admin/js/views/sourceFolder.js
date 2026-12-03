import { adminSourceFoldersUrl, apiRequest, normalizeError } from "../api.js";
import { canAdminAction } from "../auth.js";
import { clearNode, createButton, createEl } from "../dom.js";
import { state } from "../state.js";

// Server folders in the collection form: where a collection's documents come from (uploads, or a folder under the
// root the server owner shared). The server decides everything (GET /v1/admin/source-folders lists the subfolders,
// the collection API checks the choice); the panel shows what it returns and keeps no list of folders.

const el = (id) => document.getElementById(id);

const picker = { path: "", requestId: 0 };

// How the server owner shares folders. The panel cannot do it: the folder is a machine setting (.env), and Docker
// mounts it only when the stack starts.
const SHARE_WITH_DOCKER = "With Docker: in the .env file next to docker-compose.yml, set RAG_SOURCE_FOLDERS_HOST_DIR to a folder on that computer (for example C:/Users/<you>/Documents), then run docker compose up -d.";
const SHARE_WITHOUT_DOCKER = "Without Docker: set RAG_SOURCE_FOLDERS_DIR in the server's .env to that folder and restart the server.";
const SAFETY = "For safety, only the person who runs the server can share a folder; admins then choose folders inside it here.";
const NOT_SET_UP_HINT = `To read folders you already have instead of uploads, the server owner shares one folder once. ${SAFETY} ${SHARE_WITH_DOCKER} ${SHARE_WITHOUT_DOCKER}`;
const EMPTY_ROOT_HINT = `No folders are shared yet. ${SAFETY} ${SHARE_WITH_DOCKER} Its subfolders then appear here.`;

/** Whether this session may choose server folders: the server has a root and the role may manage them. */
export function sourceFoldersUsable() {
    return Boolean(state.serverInfo?.sourceFolders?.configured) && canAdminAction("manageSourceFolders");
}

/** The folder in the form (the hidden field; empty = uploaded documents). */
export function chosenSourceFolder() {
    return el("editSourceFolder")?.value.trim() || "";
}

/** Create form: "A folder on the server" is selected but no folder has been chosen yet. */
export function sourceFolderChoiceMissing() {
    const group = el("documentsSourceChoice");
    if (!group || group.classList.contains("hidden")) return false;
    return document.querySelector('input[name="documentsSource"]:checked')?.value === "folder" && !chosenSourceFolder();
}

function announceChange() {
    // The form listens to "change" (unsaved note, re-index note).
    el("editSourceFolder")?.dispatchEvent(new Event("change", { bubbles: true }));
}

function renderChosen() {
    const folder = chosenSourceFolder();
    const text = el("sourceFolderChosen");
    if (text) text.textContent = folder || "No folder chosen yet";
    const button = el("btnSourceFolderChoose");
    if (button) {
        button.textContent = folder ? "Change folder" : "Choose folder";
        button.classList.toggle("hidden", !sourceFoldersUsable());
    }
}

function closePicker() {
    picker.requestId += 1;
    el("sourceFolderPicker")?.classList.add("hidden");
}

function showPickerError(error) {
    const box = el("sourceFolderError");
    if (!box) return;
    box.textContent = error ? normalizeError(error).message : "";
    box.classList.toggle("hidden", !error);
}

function renderCrumbs() {
    const nav = el("sourceFolderCrumbs");
    clearNode(nav);
    const parts = picker.path ? picker.path.split("/") : [];
    const link = "font-semibold text-indigo-600 hover:text-indigo-800";
    if (parts.length === 0) {
        nav.appendChild(createEl("span", "font-semibold text-slate-800", "Server folders"));
        return;
    }
    nav.appendChild(createButton("Server folders", link, () => loadPicker("")));
    parts.forEach((part, index) => {
        nav.appendChild(createEl("span", "text-slate-400", "/"));
        if (index === parts.length - 1) {
            nav.appendChild(createEl("span", "break-all font-semibold text-slate-800", part));
        } else {
            nav.appendChild(createButton(part, `break-all ${link}`, () => loadPicker(parts.slice(0, index + 1).join("/"))));
        }
    });
}

function renderPickerList(folders, message) {
    const list = el("sourceFolderList");
    clearNode(list);
    if (message) {
        list.appendChild(createEl("p", "text-xs italic text-slate-500", message));
        return;
    }
    if (picker.path) {
        const up = picker.path.split("/").slice(0, -1).join("/");
        list.appendChild(createButton("Up one level", "block w-full rounded-md px-2 py-1 text-left text-xs text-slate-600 hover:bg-white", () => loadPicker(up)));
    }
    if (folders.length === 0) {
        list.appendChild(createEl("p", "px-2 py-1 text-xs italic text-slate-500", picker.path ? "No subfolders here." : EMPTY_ROOT_HINT));
        return;
    }
    folders.forEach((folder) => {
        list.appendChild(createButton(
            folder.name,
            "block w-full break-all rounded-md px-2 py-1 text-left font-mono text-xs text-slate-800 hover:bg-white",
            () => loadPicker(folder.path),
            { title: `Open ${folder.path}` },
        ));
    });
}

function renderUseButton() {
    const use = el("btnSourceFolderUse");
    if (!use) return;
    // The root itself is not a folder to choose.
    use.disabled = !picker.path;
    use.title = picker.path ? "" : "Open a folder first; the root itself cannot be used.";
}

async function loadPicker(path) {
    const requestId = ++picker.requestId;
    renderPickerList([], "Loading folders...");
    showPickerError(null);
    try {
        const data = await apiRequest(adminSourceFoldersUrl(path));
        if (requestId !== picker.requestId) return;
        if (data?.configured === false) {
            picker.path = "";
            renderCrumbs();
            renderUseButton();
            renderPickerList([], `Server folders are not set up on this server. ${NOT_SET_UP_HINT}`);
            return;
        }
        picker.path = typeof data?.path === "string" ? data.path : path;
        renderCrumbs();
        renderUseButton();
        renderPickerList(Array.isArray(data?.folders) ? data.folders : []);
    } catch (error) {
        if (requestId !== picker.requestId) return;
        showPickerError(error);
        renderCrumbs();
        renderUseButton();
        renderPickerList([], picker.path ? "The folder could not be listed." : "The server folders could not be listed.");
    }
}

function openPicker() {
    if (!sourceFoldersUsable()) return;
    picker.path = chosenSourceFolder().split("/").slice(0, -1).join("/");
    el("sourceFolderPicker")?.classList.remove("hidden");
    renderCrumbs();
    renderUseButton();
    void loadPicker(picker.path);
}

/**
 * Sets up the Documents section of the collection form. A new collection (null) may choose uploads or a server
 * folder when the session may; a saved one shows where its documents come from, and a folder collection lets an
 * admin pick another folder. Switching between uploads and a folder is not offered (the server refuses it).
 */
export function syncSourceFields(collection) {
    closePicker();
    const create = !collection;
    const usable = sourceFoldersUsable();
    const folder = collection?.sourceFolder || "";
    const hidden = el("editSourceFolder");
    if (hidden) hidden.value = folder;

    const uploadsRadio = document.querySelector('input[name="documentsSource"][value="uploads"]');
    if (uploadsRadio) uploadsRadio.checked = true;
    el("documentsSourceChoice")?.classList.toggle("hidden", !(create && usable));
    el("sourceFolderField")?.classList.toggle("hidden", !folder);

    const note = el("sourceNote");
    if (note) {
        note.classList.toggle("hidden", create && usable);
        // An admin who could choose a folder once the server owner shares one is told how.
        const canShare = canAdminAction("manageSourceFolders") && !state.serverInfo?.sourceFolders?.configured;
        note.textContent = create
            ? `Documents are uploaded and managed in the Documents tab; each collection keeps its own.${canShare ? ` ${NOT_SET_UP_HINT}` : ""}`
            : folder
                ? "The documents are read from a folder on the server. They are read-only here; add, change or remove files in that folder."
                : "Uploaded documents. Add and remove them in the Documents tab; each collection keeps its own.";
    }
    renderChosen();
}

export function bindSourceFolderEvents() {
    document.querySelectorAll('input[name="documentsSource"]').forEach((radio) => {
        radio.addEventListener("change", () => {
            const folder = document.querySelector('input[name="documentsSource"]:checked')?.value === "folder";
            closePicker();
            const hidden = el("editSourceFolder");
            if (hidden) hidden.value = "";
            el("sourceFolderField")?.classList.toggle("hidden", !folder);
            renderChosen();
            if (folder) openPicker();
        });
    });
    el("btnSourceFolderChoose")?.addEventListener("click", () => openPicker());
    el("btnSourceFolderCancel")?.addEventListener("click", () => closePicker());
    el("btnSourceFolderUse")?.addEventListener("click", () => {
        if (!picker.path) return;
        const hidden = el("editSourceFolder");
        if (hidden) hidden.value = picker.path;
        closePicker();
        renderChosen();
        announceChange();
    });
}
