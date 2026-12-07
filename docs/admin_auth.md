# Admin auth

Sign-in is always on. It protects the admin panel (`/admin`) and the admin API (`/v1/admin/**`); there is no mode without it and no setting to turn it off. One server serves one organisation: the admin is the server's owner, and every user belongs to the `default` tenant.

The public `/v1/rag/**` API is protected by collection access keys instead. By default every `/v1/rag` request needs a key or an admin session (Settings > Apps & websites > Public API needs an access key); see [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

## The first admin: the setup code

A new server has no user. While there is none, the server prints a one-time **setup code** (about 100 bits) to its console or log when it starts:

```sh
docker compose logs backend      # with Docker
```

Open `/admin`. The sign-in page shows **Create the first admin**: enter the setup code, a username and a password (twice). The admin is created in one step and signed in. The code works only while there is no user, only from the console (never over HTTP); after a wrong code, the next attempt waits a second. Two setups never both succeed. A new code is made at each start while there is still no user.

Right after that, the panel shows a one-time **setup** page to the new admin: which vector databases, embedding models and (optional) chat models and rerankers to install (nothing is installed before this), which of them new collections use by default, and whether to create the sample collection. An "Installing" step shows the progress. It shows once per server (the server stores that it is due, with the first admin) and needs `manageSettings`; Settings changes the defaults later. See [defaults for new collections and the setup wizard](./admin_api_endpoints.md#defaults-for-new-collections-and-the-setup-wizard).

API clients use `GET` and `POST /v1/admin/setup`; see [First admin and users](./admin_api_endpoints.md#first-admin-and-users) for the request and the errors.

## Users

Admins manage users in the panel (**Users**) or with `/v1/admin/users`:

- Usernames: 1 to 64 characters, letters, digits, dot, dash or underscore; stored in lower case.
- Passwords: 12 to 256 characters. They are stored only as scrypt hashes. The limits come from `GET /v1/admin/users` (`passwordRule`, `usernameRule`), so a client never keeps its own copy.
- The last admin can be neither demoted nor removed (409 `LAST_ADMIN`).
- Everyone changes their own password in the panel (**Change password**) or with `PUT /v1/admin/account/password`. It asks for the current password, ends the user's other sessions and renews this one.

A lost password: there is no e-mail reset. Run where the server's data folder is:

```sh
npm run admin:reset-password -- <username>
docker compose exec backend node dist/admin/resetPassword.js <username>     # with Docker
```

It prints a new random password once and signs that user out. Change it after signing in.

## Roles and capabilities

| Role | Capabilities |
| ---- | ------------ |
| `viewer` | `read` |
| `operator` | `read`, `createCollection`, `validateCollection`, `updateCollection`, `reindexCollection`, `cancelJob`, `manageDocuments` |
| `admin` | everything of `operator`, plus `deleteCollection`, `deleteJob`, `bulkDeleteJobs`, `manageEmbeddingServices`, `manageChatServices` (also the chat choice and the default system prompt), `manageRetrievalModels`, `manageSourceFolders`, `manageAccessKeys`, `manageUsers`, `manageSettings` |

`manageSourceFolders` is needed to choose or change the server folder a collection reads (`sourceFolder`) and to browse the folders (`GET /v1/admin/source-folders`). An operator can still re-index, validate and edit the other settings of a folder collection, but cannot choose or change its folder: a folder gives read access to documents on the server, and `sourcePath` was removed once because any operator could use it to index any folder (see [architecture.md](./architecture.md#55-indexing-layer)).

`manageEmbeddingServices` and `manageChatServices` decide where questions and document text are sent, and the server makes requests to the URLs entered there; `manageRetrievalModels` adds and removes the embedding and reranker models of the whole server (they are downloaded from Hugging Face and use disk space; see [Retrieval models](./admin_api_endpoints.md#retrieval-models)); `manageAccessKeys` opens a collection to other apps and websites; `manageUsers` decides who signs in; `manageSettings` changes server-wide limits. That is why only admins have them. Everyone signed in can read the settings (`GET /v1/admin/settings`). `GET /v1/admin/auth/session` and `GET /v1/admin/users` (roles) return the capability lists, so clients never keep their own.

## Sessions

- The sign-in sets an HMAC-signed, `HttpOnly`, `SameSite=Lax` session cookie (`rag_admin_session`, marked `Secure` when `NODE_ENV=production`). A session lasts 8 hours.
- Sessions are checked against the user on every request: a removed user or a changed password is signed out at once, and a role change applies at once.
- The session secret is random per process and kept in memory: a restart signs everyone out. There is nothing to configure.
- Every state-changing admin request needs a single-use action token (CSRF protection), bound to the session, tenant, method and path, valid for 5 minutes.
- The admin panel redirects to `/admin/login` when there is no session.
- The admin API takes the tenant and user from the session and ignores `x-tenant-id` / `x-user-id` headers.

## Sign-in throttling

10 failed sign-ins for one client and username block that pair for 15 minutes: `429 RATE_LIMIT_EXCEEDED` with `Retry-After`. Parallel attempts count too.

Known limit: the client is told apart by its IP address. Behind a reverse proxy (HTTPS, a domain) every request comes from the proxy's address, so 10 wrong passwords for a name from anywhere block that name for everyone for 15 minutes. Set [`RAG_TRUST_PROXY`](./configuration.md#behind-a-reverse-proxy) in `.env` so the server reads each client's own address from `X-Forwarded-For`; the lockout then counts per real client. Without it (or if the proxy does not pass the header), keep admin names that are hard to guess (not `admin`), and limit who can reach `/admin` at the proxy if you can. An unknown username takes as long to answer as a wrong password (so names cannot be probed by timing), and password hashing is asynchronous, so a sign-in does not block other requests.

Sign-ins are in the audit log: `login_succeeded`, `login_failed`, `login_locked` (status `rejected`, 429) and `logout`, each with the user name that was tried (lower case, at most 64 characters), the client address and the browser's user agent; the password is never recorded. A flood of failed sign-ins is written once a minute per name and address (the next row says how many were left out); details: [admin_api_endpoints.md](./admin_api_endpoints.md#get-v1adminaudit-log).

## Session flow (for API clients)

The order of calls (setup check, login, session, action token, logout) is in [Admin Authentication](./admin_api_endpoints.md#admin-authentication); requests and responses are in [admin_api_endpoints.md](./admin_api_endpoints.md), with examples in [http_workflows.md](./http_workflows.md#2-admin-auth-flow).
