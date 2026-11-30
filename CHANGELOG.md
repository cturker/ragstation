# Changelog

What each release changed. The Docker image `ghcr.io/kmkarakaya/ragstation:latest` is the newest release; every release also has its own image tag (for example `0.1.0`), and `edge` follows the main branch between releases. How to update: [README, Level 1](README.md#level-1--try-it-in-5-minutes). Planned features: [docs/roadmap.md](docs/roadmap.md).

Before 1.0, a release may change the API or settings in ways that need action; its notes then say what to do (for example re-index a collection).

## 0.1.0 (2026-11-30)

The first release.

- **Collections of your documents.** Upload TXT, MD, PDF, DOC and DOCX files in the admin panel or through the API. Each collection is indexed on its own; a re-index copies the files that did not change and rebuilds only the rest. A new index replaces the old one only when it is complete, so searches keep working while a collection is re-indexed.
- **Embeddings.** A built-in model (EmbeddingGemma, runs on the CPU in the server, downloaded on first use) or any OpenAI-compatible embedding service, such as Ollama or OpenAI, chosen per collection.
- **Search and answers.** `retrieve` returns the passages that match a question; `query` also writes an answer with a chat model of your choice (any OpenAI-compatible service), optional. Live progress of each step with `Accept: text/event-stream`.
- **Use in your app.** Access keys per collection (read only, allowed websites, their own request limit), and ready-made code: a chat widget to paste into a web page, JavaScript, curl, PowerShell and Python.
- **Admin panel.** Sign-in with users and roles (viewer, operator, admin), first admin created with a one-time setup code; collections, documents, jobs, embedding and chat services, settings, audit log and system health.
- **Runs on one machine.** `docker compose up -d` starts the server and Chroma; a sample collection is created and indexed on the first start. Machine settings in `.env`, everything else in the admin panel.
