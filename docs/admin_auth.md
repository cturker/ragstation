# Admin auth

Sign-in is always on. It protects the admin panel (`/admin`) and the admin API (`/v1/admin/**`); there is no mode without it and no setting to turn it off. One server serves one organisation: the admin is the server's owner, and every user belongs to the `default` tenant.

The public `/v1/rag/**` API is protected by collection access keys instead. By default every `/v1/rag` request needs a key or an admin session (Settings > Apps & websites > Public API needs an access key); see [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

## The first admin: the setup code

A new server has no user. While there is none, the server prints a one-time **setup code** (about 100 bits) to its console or log when it starts:

```sh
docker compose logs backend      # with Docker
```

Open `/admin`. The sign-in page shows **Create the first admin**: enter the setup code, a username and a password (twice). The admin is created in one step and signed in. The code works only while there is no user, only from the console (never over HTTP); after a wrong code, the next attempt waits a second. Two setups never both succeed. A new code is made at each start while there is still no user.

For API clients:

- `GET /v1/admin/setup` returns `{ "required": true }` while there is no user.
- `POST /v1/admin/setup` with `{ "setupCode", "username", "password" }` creates the first admin and returns 201 with the session and the cookie. Errors: 403 `SETUP_CODE_INVALID`, 409 `SETUP_DONE` (a user exists), 429 (the previous attempt was a wrong code less than a second ago).

## Users

Admins manage users in the panel (**Users**) or with `/v1/admin/users`:

- Usernames: 1 to 64 characters, letters, digits, dot, dash or underscore; stored in lower case.
- Passwords: 12 to 256 characters. They are stored only as scrypt hashes. The limits come from `GET /v1/admin/users` (`passwordRule`, `usernameRule`), so a client never keeps its own copy.
- The last admin can be neither demoted nor removed (409 `LAST_ADMIN`).
- Everyone changes their own password with `PUT /v1/admin/account/password` (panel: **Change password**). It asks for the current password (403 `PASSWORD_INVALID` when it is wrong), ends the user's other sessions and renews this one.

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
| `admin` | everything of `operator`, plus `deleteCollection`, `deleteJob`, `bulkDeleteJobs`, `manageEmbeddingServices`, `manageChatServices` (also the chat choice), `manageAccessKeys`, `manageUsers`, `manageSettings` |

`manageEmbeddingServices` and `manageChatServices` decide where questions and document text are sent, and the server makes requests to the URLs entered there; `manageAccessKeys` opens a collection to other apps and websites; `manageUsers` decides who signs in; `manageSettings` changes server-wide limits. That is why only admins have them. Everyone signed in can read the settings (`GET /v1/admin/settings`). `GET /v1/admin/auth/session` and `GET /v1/admin/users` (roles) return the capability lists, so clients never keep their own.

## Sessions

- The sign-in sets an HMAC-signed, `HttpOnly`, `SameSite=Lax` session cookie (`rag_admin_session`, marked `Secure` when `NODE_ENV=production`). A session lasts 8 hours.
- Sessions are checked against the user on every request: a removed user or a changed password is signed out at once, and a role change applies at once.
- The session secret is random per process and kept in memory: a restart signs everyone out. There is nothing to configure.
- Every state-changing admin request needs a single-use action token (CSRF protection), bound to the session, tenant, method and path, valid for 5 minutes.
- The admin panel redirects to `/admin/login` when there is no session.
- The admin API takes the tenant and user from the session and ignores `x-tenant-id` / `x-user-id` headers.

## Sign-in throttling

10 failed sign-ins for one client and username block that pair for 15 minutes: `429 RATE_LIMIT_EXCEEDED` with `Retry-After`. Parallel attempts count too.

Known limit: the client is told apart by its IP address. Behind a reverse proxy (HTTPS, a domain) every request comes from the proxy's address, so 10 wrong passwords for a name from anywhere block that name for everyone for 15 minutes. Until this is handled, keep admin names that are hard to guess (not `admin`), and limit who can reach `/admin` at the proxy if you can. An unknown username takes as long to answer as a wrong password (so names cannot be probed by timing), and password hashing is asynchronous, so a sign-in does not block other requests.

## Session flow (for API clients)

1. `GET /v1/admin/setup` once on boot; if `required` is true, show the setup form (`POST /v1/admin/setup`).
2. `POST /v1/admin/auth/login` with `{ "username": "...", "password": "..." }`; the backend verifies the stored hash and sets the session cookie. 401 means wrong name or password.
3. `GET /v1/admin/auth/session` restores the session on boot: `{ authenticated: true, session, capabilities }`, or 401 when not signed in.
4. Before each state-changing request, fetch a token with `POST /v1/admin/auth/action-token` and send it as the `x-admin-action-token` header.
5. `POST /v1/admin/auth/logout` clears the cookie.

Full request and response details: [admin_api_endpoints.md](./admin_api_endpoints.md) and [http_workflows.md](./http_workflows.md).
