/**
 * The Help topics: the one list of what the panel links to in the documentation of the version that runs (label and
 * repository path, with an #anchor where a section is meant). Pure data with no DOM, so test/admin.help.test.ts can
 * check that every file and heading exists; js/help.js shows them, with the base address from the server
 * (GET /v1/admin/server-info, `release.docsUrl`).
 */
export const HELP_TOPICS = {
    /** The Help section of the sidebar. */
    sidebar: [
        { label: "Getting started", path: "README.md" },
        { label: "Update to a new version", path: "README.md#update-to-a-new-version" },
        { label: "Troubleshooting", path: "README.md#troubleshooting" },
        { label: "Settings", path: "docs/configuration.md" },
        { label: "Public API", path: "docs/user_api_endpoints.md" },
        { label: "Admin API", path: "docs/admin_api_endpoints.md" },
        { label: "Build an app with AI", path: "docs/building_with_ai.md" },
        { label: "What's new", path: "CHANGELOG.md" },
        { label: "Roadmap", path: "docs/roadmap.md" },
    ],
    /** The help icon next to the title of each main view (key: the view's id). */
    views: {
        collections: { label: "Collections", path: "README.md#level-2--search-your-own-documents" },
        jobs: { label: "Jobs", path: "docs/admin_api_endpoints.md#job-endpoints" },
        "embedding-services": { label: "Embedding services", path: "README.md#level-5--choose-the-embedding-model" },
        "retrieval-models": { label: "Retrieval models", path: "docs/operations.md#retrieval-models" },
        "chat-services": { label: "Chat services and default prompt", path: "README.md#level-4--get-written-answers-optional" },
        audit: { label: "Audit log", path: "docs/admin_api_endpoints.md#get-v1adminaudit-log" },
        users: { label: "Users", path: "docs/admin_auth.md" },
        settings: { label: "Settings", path: "docs/configuration.md" },
        health: { label: "System health", path: "README.md#troubleshooting" },
    },
    /** The help icon next to the tabs of a collection (key: the tab's id). */
    tabs: {
        ready: { label: "Status", path: "docs/user_api_endpoints.md#get-v1ragcollectionscollectionidready" },
        files: { label: "Documents", path: "README.md#level-2--search-your-own-documents" },
        playground: { label: "Try it", path: "docs/user_api_endpoints.md#post-v1ragcollectionscollectionidretrieve" },
        evaluation: { label: "Evaluation", path: "docs/admin_api_endpoints.md#evaluation" },
        keys: { label: "Access keys", path: "docs/user_api_endpoints.md#access-keys-websites-and-cors" },
        use: { label: "Code samples", path: "README.md#put-a-collection-into-an-app-or-a-website" },
        assistants: { label: "MCP", path: "docs/user_api_endpoints.md#mcp-server-post-v1ragmcp" },
        chatbot: { label: "Chatbot prompt", path: "docs/admin_api_endpoints.md#the-system-prompt-of-answers" },
        editor: { label: "Collection settings", path: "docs/admin_api_endpoints.md#immediate-vs-reindex-bound-fields" },
    },
};
