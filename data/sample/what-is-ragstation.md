# What is RAGStation?

RAGStation is a self-hosted, LLM-agnostic retrieval server that finds the evidence in your documents. You upload your documents; it indexes them, and your application, script or AI assistant asks it for the passages that are most relevant to a question.

It is LLM-agnostic: retrieval does not need a chat model. Your application receives the relevant passages and passes them to whichever large language model you prefer. Generating a written answer inside RAGStation is optional; it works with any OpenAI-compatible chat API (a local Ollama, OpenAI, OpenRouter, LM Studio, vLLM).

## What you get

- Collections: each collection is a set of uploaded documents, indexed with its own settings.
- A public HTTP API under /v1/rag to list collections, check readiness and retrieve passages.
- An admin panel at /admin to create collections, upload documents, start re-indexing and try searches in the Playground, and to manage users, embedding and chat services and the server's settings. Only the machine settings (port, the vector database and its address, folders) are in a .env file.
- Access keys and ready-made code (a chat widget to paste into any web page, JavaScript, curl, PowerShell and Python) to use a collection from your own app or website.
- A built-in embedding model that runs on the CPU, so no external service is needed to get started.

## Who it is for

- Companies and teams that want search and answers over their own documents (handbooks, policies, product documentation, support articles) on their own server, with users and roles, access keys and an audit log.
- Developers who build a chatbot, a support widget or an internal tool and want retrieval over their own documents.
- Individuals who want to search their own document library on their own computer.
- Anyone who connects documents to an AI assistant or agent.

The sample documents you are reading are indexed automatically on the first start, so you can try a search right away. Try asking "What is a chunk?" or "Which file formats can I index?".
