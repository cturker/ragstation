/**
 * Ready-to-use code that asks one collection through the public RAG API (/v1/rag), filled in with the server's
 * address, the collection and an access key: a single-file HTML chatbot, a JavaScript function, a curl command and a
 * Python function. Generated on the server (GET /v1/admin/collections/:id/snippets) so every client shows the same.
 *
 * Every value put into code is escaped for its language. The collection name comes from operators, so these
 * escapes are a security boundary: a name must never break out of a string or a page element.
 */

import type { Notice } from "../http/accessKeyText.js";

export type SnippetMode = "query" | "retrieve";

export type CollectionSnippet = {
  id: "html-chatbot" | "javascript" | "curl" | "python";
  title: string;
  language: "html" | "javascript" | "bash" | "python";
  /** A file name to save it as, when it is a whole file. */
  fileName?: string;
  /** What it does and where it works, for the chosen mode and key. */
  description: string;
  /** What stops this code from working as it is (for example a key that allows no website, for web pages). */
  warnings: Notice[];
  code: string;
};

export type CollectionSnippetInput = {
  /** The server's address without a trailing slash, e.g. https://rag.example.com. */
  baseUrl: string;
  collectionId: string;
  displayName: string;
  /** "query" (a written answer with sources) when the tenant has a chat LLM, else "retrieve" (matching passages). */
  mode: SnippetMode;
  /** The access key, or null for a placeholder the user replaces. */
  accessKey: string | null;
  /** The chosen key's websites (allowedOrigins), or null without a key. */
  allowedOrigins: string[] | null;
};

export const ACCESS_KEY_PLACEHOLDER = "YOUR_ACCESS_KEY";
const EXAMPLE_QUESTION = "What is this collection about?";

/** A JavaScript string literal that is also safe inside an HTML <script> element. */
export function jsString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Text (or an attribute value) inside HTML. */
export function htmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A Python string literal (a JSON string is a valid one; non-ASCII stays readable, the file is UTF-8). */
export function pyString(value: string): string {
  return JSON.stringify(value);
}

/** One shell word in single quotes (POSIX shells). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A comment line's text: no line breaks, so a name cannot end the comment. */
function commentText(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ");
}

function endpoint(input: CollectionSnippetInput, mode: SnippetMode = input.mode): string {
  return `${input.baseUrl}/v1/rag/collections/${encodeURIComponent(input.collectionId)}/${mode}`;
}

function htmlChatbot(input: CollectionSnippetInput, key: string): string {
  const title = htmlText(input.displayName);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #f1f5f9; color: #0f172a; }
  .chat { max-width: 760px; margin: 0 auto; min-height: 100vh; display: flex; flex-direction: column; background: #fff; }
  header { padding: 16px 20px; border-bottom: 1px solid #e2e8f0; }
  header h1 { margin: 0; font-size: 18px; }
  header p { margin: 4px 0 0; font-size: 13px; color: #64748b; }
  .messages { flex: 1; overflow-y: auto; padding: 20px; display: flex; flex-direction: column; gap: 12px; }
  .message { max-width: 85%; padding: 10px 14px; border-radius: 14px; font-size: 15px; line-height: 1.5; white-space: pre-wrap; }
  .message p { margin: 0; }
  .user { align-self: flex-end; background: #4f46e5; color: #fff; }
  .bot { align-self: flex-start; background: #f1f5f9; }
  .pending { color: #64748b; font-style: italic; }
  .error { background: #fef2f2; color: #b91c1c; }
  .sources { margin: 8px 0 0; padding-left: 18px; font-size: 13px; color: #475569; white-space: normal; }
  .sources li { margin-top: 4px; }
  form { display: flex; gap: 8px; padding: 12px 20px; border-top: 1px solid #e2e8f0; }
  input { flex: 1; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 10px; font-size: 15px; }
  button { padding: 10px 18px; border: 0; border-radius: 10px; background: #4f46e5; color: #fff; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: wait; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
</head>
<body>
<main class="chat">
  <header>
    <h1>${title}</h1>
    <p>Ask a question about these documents.</p>
  </header>
  <div id="messages" class="messages" aria-live="polite"></div>
  <form id="ask-form">
    <label for="question" class="visually-hidden">Your question</label>
    <input id="question" autocomplete="off" placeholder="Ask a question..." required>
    <button type="submit">Ask</button>
  </form>
</main>
<script>
// A chatbot for one RAGStation collection, generated by RAGStation. Edit it freely.
// Every question is answered on its own: the API keeps no conversation history.
// The access key is visible to anyone who opens this page; that is expected. It can only read this
// collection, only from the websites allowed for it, and RAGStation's admin panel can delete it at any time.
var RAGSTATION_URL = ${jsString(input.baseUrl)};
var COLLECTION_ID = ${jsString(input.collectionId)};
var ACCESS_KEY = ${jsString(key)};
// "query": a written answer with its sources; "retrieve": the passages that match the question.
var MODE = ${jsString(input.mode)};

var messages = document.getElementById("messages");
var form = document.getElementById("ask-form");
var input = document.getElementById("question");
var button = form.querySelector("button");

function addMessage(className, text) {
  var message = document.createElement("div");
  message.className = "message " + className;
  var paragraph = document.createElement("p");
  paragraph.textContent = text;
  message.appendChild(paragraph);
  messages.appendChild(message);
  messages.scrollTop = messages.scrollHeight;
  return message;
}

function fileName(path) {
  return (path || "").replace(/^.*[\\\\/]/, "") || "document";
}

function addSources(message, sources) {
  if (!sources || sources.length === 0) return;
  var list = document.createElement("ol");
  list.className = "sources";
  sources.forEach(function (source) {
    var item = document.createElement("li");
    var name = document.createElement("strong");
    name.textContent = fileName(source.sourcePath);
    var text = source.content || "";
    item.appendChild(name);
    item.appendChild(document.createTextNode(" " + (text.length > 300 ? text.slice(0, 300) + "..." : text)));
    list.appendChild(item);
  });
  message.appendChild(list);
}

async function post(mode, question) {
  var response = await fetch(RAGSTATION_URL + "/v1/rag/collections/" + encodeURIComponent(COLLECTION_ID) + "/" + mode, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + ACCESS_KEY },
    body: JSON.stringify({ question: question })
  });
  var body = await response.json().catch(function () { return null; });
  return { response: response, body: body };
}

async function ask(question) {
  var result = await post(MODE, question);
  // Without a chat LLM (none chosen yet, or it was removed) /query answers 503 CHAT_NOT_CONFIGURED: the page then
  // shows the matching passages (retrieve) instead, so it keeps working.
  if (MODE === "query" && result.response.status === 503 && result.body && result.body.code === "CHAT_NOT_CONFIGURED") {
    result = await post("retrieve", question);
  }
  var response = result.response;
  var body = result.body;
  if (!response.ok) {
    // Errors are { code, message, status }; 429 and 503 also say when to try again.
    var retryAfter = response.headers.get("Retry-After");
    var text = (body && body.message) || "The request failed (HTTP " + response.status + ").";
    throw new Error(retryAfter ? text + " Try again in " + retryAfter + " s." : text);
  }
  return body;
}

form.addEventListener("submit", async function (event) {
  event.preventDefault();
  var question = input.value.trim();
  if (!question) return;
  input.value = "";
  button.disabled = true;
  addMessage("user", question);
  var reply = addMessage("bot pending", MODE === "query" ? "Thinking..." : "Searching...");
  try {
    var result = await ask(question);
    reply.className = "message bot";
    if (typeof result.answer === "string") {
      reply.firstChild.textContent = result.answer;
    } else {
      reply.firstChild.textContent = result.sources.length > 0
        ? "Passages that match your question:"
        : "No passage matches this question.";
    }
    addSources(reply, result.sources);
  } catch (error) {
    reply.className = "message bot error";
    reply.firstChild.textContent = error instanceof TypeError
      ? "Could not reach RAGStation: the server is down, or this website may not use the access key."
      : error.message;
  } finally {
    button.disabled = false;
    input.focus();
  }
});
</script>
</body>
</html>
`;
}

function javascriptFunction(input: CollectionSnippetInput, key: string): string {
  const result = input.mode === "query"
    ? `  // result.answer: the written answer (missing when the server had no chat LLM and sent the passages instead);
  // result.sources: [{ content, sourcePath, distanceScore }]
  .then((result) => console.log(result.answer ?? "(no written answer)", result.sources))`
    : `  // result.sources: [{ content, sourcePath, distanceScore }], closest first
  .then((result) => console.log(result.sources))`;
  const fallback = input.mode === "query"
    ? `
  // Without a chat LLM (none chosen yet, or it was removed) /query answers 503 CHAT_NOT_CONFIGURED: ask for the
  // matching passages (retrieve) instead, so the app keeps working.
  if (!response.ok && body.code === "CHAT_NOT_CONFIGURED") return post("retrieve", question).then(check);`
    : "";
  return `// Ask the ${commentText(JSON.stringify(input.displayName))} collection of RAGStation.
// Works in browsers (on a website allowed for the key) and in Node.js 18+.
const RAGSTATION_URL = ${jsString(input.baseUrl)};
const COLLECTION_ID = ${jsString(input.collectionId)};
const ACCESS_KEY = ${jsString(key)};

async function post(mode, question) {
  const response = await fetch(\`\${RAGSTATION_URL}/v1/rag/collections/\${encodeURIComponent(COLLECTION_ID)}/\${mode}\`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: \`Bearer \${ACCESS_KEY}\` },
    body: JSON.stringify({ question }),
  });
  return { response, body: await response.json() };
}

async function askCollection(question) {
  const { response, body } = await post(${jsString(input.mode)}, question);${fallback}
  return check({ response, body });
}

function check({ response, body }) {
  if (!response.ok) {
    // body: { code, message, status }; 429 and 503 also send Retry-After (seconds).
    const error = new Error(body.message);
    error.code = body.code;
    error.status = response.status;
    error.retryAfter = response.headers.get("Retry-After");
    throw error;
  }
  return body;
}

askCollection(${jsString(EXAMPLE_QUESTION)})
${result}
  .catch((error) => console.error(error.code, error.message));
`;
}

function curlCommand(input: CollectionSnippetInput, key: string): string {
  const other: SnippetMode = input.mode === "query" ? "retrieve" : "query";
  const otherNote = other === "retrieve"
    ? "# Only the matching passages, without a written answer:"
    : "# A written answer (needs a chat LLM, chosen in the admin panel's Chat services):";
  const queryNote = input.mode === "query"
    ? "# Without a chat LLM (none chosen, or it was removed) this answers 503 CHAT_NOT_CONFIGURED: use /retrieve, below.\n"
    : "";
  return `# Ask the ${commentText(JSON.stringify(input.displayName))} collection (bash, zsh; on Windows use Git Bash or WSL).
${queryNote}curl -sS -X POST ${shellQuote(endpoint(input))} \\
  -H ${shellQuote(`Authorization: Bearer ${key}`)} \\
  -H 'Content-Type: application/json' \\
  -d ${shellQuote(JSON.stringify({ question: EXAMPLE_QUESTION }))}

${otherNote}
# ${commentText(endpoint(input, other))}
`;
}

function pythonFunction(input: CollectionSnippetInput, key: string): string {
  const printResult = input.mode === "query"
    ? `    print(result["answer"])
    for source in result["sources"]:
        print("-", source.get("sourcePath"), source.get("distanceScore"))`
    : `    for source in result["sources"]:
        print("-", source.get("sourcePath"), source.get("distanceScore"))
        print("  ", source["content"][:200])`;
  return `"""Ask the ${pyDocText(input.displayName)} collection of RAGStation (Python 3.8+, standard library only)."""
import json
import os
import urllib.error
import urllib.parse
import urllib.request

RAGSTATION_URL = ${pyString(input.baseUrl)}
COLLECTION_ID = ${pyString(input.collectionId)}
# Better: keep the key out of the code and set RAGSTATION_ACCESS_KEY in the environment.
ACCESS_KEY = os.environ.get("RAGSTATION_ACCESS_KEY", ${pyString(key)})


def ask_collection(question):
    """Returns the response body; raises RuntimeError with the API's error code and message."""${input.mode === "query" ? `
    # Without a chat LLM (none chosen, or it was removed) /query raises CHAT_NOT_CONFIGURED: change "/query" to
    # "/retrieve" below to get the matching passages instead of a written answer.` : ""}
    url = RAGSTATION_URL + "/v1/rag/collections/" + urllib.parse.quote(COLLECTION_ID, safe="") + "/${input.mode}"
    request = urllib.request.Request(
        url,
        data=json.dumps({"question": question}).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + ACCESS_KEY},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        # The body is { code, message, status }; 429 and 503 also send Retry-After (seconds).
        try:
            body = json.load(error)
        except ValueError:
            body = {}
        raise RuntimeError(f"{body.get('code', error.code)}: {body.get('message', error.reason)}") from None


if __name__ == "__main__":
    result = ask_collection(${pyString(EXAMPLE_QUESTION)})
${printResult}
`;
}

/** Text inside a Python docstring: no quotes or backslashes that could end or change it. */
function pyDocText(value: string): string {
  return commentText(value).replace(/\\/g, "/").replace(/"/g, "'");
}

export function buildCollectionSnippets(input: CollectionSnippetInput): CollectionSnippet[] {
  const key = input.accessKey ?? ACCESS_KEY_PLACEHOLDER;
  const query = input.mode === "query";
  const origins = input.allowedOrigins;
  const noWebsite = origins !== null && origins.length === 0;
  const anyWebsite = origins !== null && origins.includes("*");
  // Where a web page with this code works, from the chosen key (or the placeholder).
  const where = origins === null
    ? "Replace YOUR_ACCESS_KEY with a key, then put it on a website the key allows."
    : anyWebsite
      ? "It works on any website, and as a file opened on a computer."
      : noWebsite
        ? ""
        : `It works on ${origins.join(", ")}.`;
  const browserWarnings = (what: string): Notice[] => noWebsite
    ? [{
      code: "ACCESS_KEY_NO_ORIGINS",
      message: `The key allows no website, so ${what} is refused in a browser. Add the website that will use it to the key's websites.`,
    }]
    : [];
  const anywhere = origins === null ? "" : "The key works here from anywhere: the website list only binds web pages.";
  const sentence = (...parts: string[]) => parts.filter(Boolean).join(" ");
  return [
    {
      id: "html-chatbot",
      title: "HTML chatbot",
      language: "html",
      fileName: "chatbot.html",
      description: sentence(
        query
          ? "A complete chat page in one file: it writes answers with the chat LLM and lists their sources, and shows the matching passages whenever no chat LLM is available."
          : "A complete chat page in one file: it shows the passages that match each question.",
        "Save it as chatbot.html.",
        where,
      ),
      warnings: browserWarnings("this page"),
      code: htmlChatbot(input, key),
    },
    {
      id: "javascript",
      title: "JavaScript",
      language: "javascript",
      description: sentence(
        query
          ? "An askCollection(question) function that returns a written answer and its sources (the matching passages whenever no chat LLM is available)."
          : "An askCollection(question) function that returns the passages that match a question.",
        "In Node.js 18+ it works anywhere; in a web page:",
        where || "web pages cannot use the key yet.",
      ),
      warnings: browserWarnings("a web page with this code"),
      code: javascriptFunction(input, key),
    },
    {
      id: "curl",
      title: "curl",
      language: "bash",
      description: sentence(
        query ? "Asks for a written answer from a terminal (bash, zsh, Git Bash)." : "Asks for the matching passages from a terminal (bash, zsh, Git Bash).",
        anywhere,
      ),
      warnings: [],
      code: curlCommand(input, key),
    },
    {
      id: "python",
      title: "Python",
      language: "python",
      fileName: "ask_collection.py",
      description: sentence(
        query
          ? "An ask_collection(question) function that returns a written answer and its sources, for back-end apps, scripts and notebooks (standard library only)."
          : "An ask_collection(question) function that returns the matching passages, for back-end apps, scripts and notebooks (standard library only).",
        anywhere,
      ),
      warnings: [],
      code: pythonFunction(input, key),
    },
  ];
}
