import { clearNode, createEl } from "./dom.js";
import { HELP_TOPICS } from "./helpTopics.js";
import { elements, state } from "./state.js";

/**
 * Help: links to the documentation of the version that runs. The only thing the server provides is the base address
 * (GET /v1/admin/server-info, `release.docsUrl`: the repository at the running version's tag, with a trailing slash);
 * the topics are in helpTopics.js. Without a docsUrl the Help section and the help icons stay hidden. Links open in a
 * new tab.
 */

/** The documentation address of a path, or null when the server gave no (usable) base address. */
export function helpUrl(path) {
    const base = state.serverInfo?.release?.docsUrl;
    if (typeof base !== "string" || !/^https?:\/\//.test(base)) return null;
    return `${base}${path}`;
}

function openInNewTab(link) {
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
}

/** Points a static help icon at a topic, or hides it when there is no documentation address. */
function setHelpIcon(icon, topic) {
    if (!icon) return;
    const url = topic ? helpUrl(topic.path) : null;
    icon.classList.toggle("hidden", !url);
    if (!url) {
        icon.removeAttribute("href");
        return;
    }
    icon.setAttribute("href", url);
    icon.setAttribute("title", `Help: ${topic.label}`);
    icon.setAttribute("aria-label", `Help: ${topic.label}`);
}

/** The icon beside the header's view title. */
export function syncViewHelp() {
    setHelpIcon(elements.viewHelp, HELP_TOPICS.views[state.currentView]);
}

/** The icon beside the collection's tabs; a tab without a topic hides it. */
export function syncTabHelp() {
    setHelpIcon(elements.tabHelp, HELP_TOPICS.tabs[state.activeTab]);
}

/** Fills the sidebar's Help section and the help icons from server-info. */
export function applyHelp() {
    const section = elements.helpSection;
    const list = elements.helpLinks;
    if (section && list) {
        clearNode(list);
        const topics = helpUrl("") ? HELP_TOPICS.sidebar : [];
        for (const topic of topics) {
            const item = createEl("li");
            const link = createEl("a", "block rounded-md py-1 pl-8 pr-3 text-sm text-slate-400 transition-colors hover:bg-slate-800 hover:text-white", topic.label);
            link.setAttribute("href", helpUrl(topic.path));
            openInNewTab(link);
            item.appendChild(link);
            list.appendChild(item);
        }
        section.classList.toggle("hidden", topics.length === 0);
    }
    syncViewHelp();
    syncTabHelp();
}
