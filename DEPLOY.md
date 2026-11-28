# Render + Neon Deployment

The app uses SQLite for local development and PostgreSQL when `DATABASE_URL` is set. Render's free web service has an ephemeral filesystem, so production data must live in an external PostgreSQL database such as Neon.

## 1. Create a Neon database

1. Create a Neon project at [neon.tech](https://neon.tech/).
2. Copy the PostgreSQL connection string. Use the pooled connection string if Neon offers one, and keep its password private.
3. Do not paste the connection string into source code or commit it to GitHub.

The app creates its tables and indexes on startup. A first deployment seeds the four default tasks automatically.

## 2. Deploy the full app

The project source is in the GitHub repository. In Render, choose **New +** then **Blueprint**, and select `WEB3TECHX/father-christmas-santa`. The blueprint creates a separate Node web service named `father-christmas-santa-app`; it does not replace the static landing-page service.

In the service's environment settings, provide `DATABASE_URL` from Neon, plus a private `ADMIN_USERNAME` and `ADMIN_PASSWORD` of at least 8 characters. The blueprint uses `npm ci` to install dependencies and `npm start` to launch the app. Choose the Free plan to avoid charges; free web services may sleep after inactivity.

Open the new web service's `onrender.com` URL. The full app is at `/`; the admin sign-in page is at `/admin`.

`ADMIN_USERNAME` and `ADMIN_PASSWORD` create the initial admin only if that username does not already exist. To rotate an existing admin password, use the server-side `npm run create-admin` script against the connected database rather than relying on changing those environment values.

## Important data notes

- A new Neon database starts empty apart from the default tasks and any admin created from the environment. Existing SQLite members, balances, and history are not automatically copied.
- The separate static site is only a landing page. The full app requires this Node web service and Neon database.
- Keep Neon credentials private. Anyone who can access the database connection string can change balances and user records.
- Render's free web service may spin down after inactivity, so the first visit after idle time can take longer. Free-tier limits and availability can change; check the providers' current plans.
- Use Neon backups/export options for recovery. Do not treat a free service as a guaranteed production or financial ledger.

## Local development

Without `DATABASE_URL`, the app continues to use SQLite in `data/santa.db`. With `DATABASE_URL` set, it uses PostgreSQL. Production startup intentionally fails if `DATABASE_URL` is missing.
