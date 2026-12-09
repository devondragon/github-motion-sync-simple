# GitHub Issue to Motion Sync

Effortlessly synchronize your [GitHub](https://github.com) Issues to [Motion](https://usemotion.com), ensuring that your project management workflow stays in sync with your development process. This service uses [Cloudflare Workers](https://workers.cloudflare.com) and [Cloudflare D1](https://developers.cloudflare.com/d1/) to securely and efficiently manage tasks across platforms, integrating GitHub issue tracking with Motion workspaces and projects.

## Key Features

- **Seamless GitHub Issue Sync**: Automatically sync new and updated GitHub issues with Motion tasks, keeping your workflow in Motion up-to-date with GitHub’s latest changes.
- **Which Issue Actions Sync**: Only the `opened`, `edited`, `closed`, and `reopened` actions of the `issues` event sync. `closed` sets the task to Motion's resolved status and `reopened` sets it back to the default status. `edited` updates only the task's name and description, so a status you set in Motion is kept. Other actions (labeled, assigned, deleted, transferred, and so on) are acknowledged and ignored.
- **Project Mapping**: Each GitHub repository is mapped to a project in Motion, and the sync automatically creates a new project in Motion if it doesn’t exist.
- **Efficient Data Handling**: Powered by Cloudflare Workers and D1 Database, ensuring low latency, high security, and minimal operational overhead.

## Table of Contents

- [Getting Started](#getting-started)
- [Contributing](#contributing)
- [License](#license)


# Getting Started

You can clone this repository, and run it on your own Cloudflare account, or you can use my free hosted version.

## Free Hosted Version

Coming soon!

## Running It Yourself

### Prerequisites

- [Cloudflare Account](https://dash.cloudflare.com/) with access to Workers and D1 Database.
- [GitHub Account](https://github.com/) with necessary permissions to set up GitHub webhooks and read issues.
- [Motion API Key](https://docs.usemotion.com/docs/motion-rest-api) with access to manage tasks and projects.


### Installation

1. **Clone the Repository**:
   ```bash
   git clone https://github.com/your-username/github-motion-sync.git
   cd github-motion-sync
   ```

2. **Create Cloudflare D1 Database**:
   This database will hold relationships and mappings from GitHub to Motion.

   ```bash
   npx wrangler d1 create github-motion-sync-simple
   ```

3. **Set Up Cloudflare Configuration**:
   Ensure your `wrangler.toml` is correctly configured with the D1 Database and Worker details.

   ```toml
   [[d1_databases]]
   binding = "DB"
   database_name = "github-motion-sync-simple"
   database_id = "$YOUR DB ID HERE$"
   ```


4. **Apply Database Migrations**:

   Run migrations locally with:

   ```bash
   npx wrangler d1 migrations apply github-motion-sync-simple
   ```

   For the remote environment:

   ```bash
   npx wrangler d1 migrations apply github-motion-sync-simple --remote
   ```

5. **Get Secrets**
   - Motion API Key: Login to your account on the [Motion website](https://app.usemotion.com), go to Settings, then API, then API Keys, and create an API Key.
   - Motion Workspace ID: Run the workspaces.js script to get the internal ID for the Motion Workspace.

```bash
MOTION_API_KEY=your_key node workspaces.js
```
The script reads the key from the `MOTION_API_KEY` environment variable instead of a command-line argument, which keeps it out of `ps` output. To keep it out of your shell history as well, start the command with a space (when `HISTCONTROL=ignorespace` or `setopt HIST_IGNORE_SPACE` is set), or load it with `read -s MOTION_API_KEY && export MOTION_API_KEY`.

This will output a list of your Motion Workspaces with their Name, and then their ID.  Please save the ID of the Workspace you want to use.


6. **Set Environment Variables**:
   - MOTION_API_KEY - The key you got in the Get Motion API Key step above
   - MOTION_WORKSPACE_ID - The ID you saved in the step above
   - GITHUB_USER_ID - your GitHub username
   - GITHUB_WEBHOOK_SECRET - a long random string used to sign webhook payloads (for example, the output of `openssl rand -hex 32`). You will enter the same value as the webhook Secret in GitHub below. The Worker rejects every webhook request if this is not set.

Push secrets to Cloudflare using `wrangler secret put $KEYNAME`
Wrangler will prompt you to provide the secert for the key name

  ```bash
  npx wrangler secret put MOTION_API_KEY
   ```

   ```bash
  npx wrangler secret put MOTION_WORKSPACE_ID
   ```
   ```bash
  npx wrangler secret put GITHUB_USER_ID
   ```
   ```bash
  npx wrangler secret put GITHUB_WEBHOOK_SECRET
   ```


7. **Deploy to Cloudflare**

   ```bash
   npx wrangler deploy
   ```

   You can use the default URL or configure a custom domain for the Worker.  You'll use this URL for the GitHub Webhook (next).

8. **Configure GitHub Repository Webhooks**
   1. In your GitHub repository settings, navigate to **Webhooks** and click **Add webhook**.
   2. Set the **Payload URL** to your Worker’s endpoint, e.g., `https://your-worker.example.workers.dev`.
   3.  Select **application/json** as the **Content type**.
   4.  Set **Secret** to the same value you stored as `GITHUB_WEBHOOK_SECRET`. GitHub uses it to sign each delivery, and the Worker returns 401 for any request whose `X-Hub-Signature-256` signature does not match.
   5.  Choose the **Just the `issues` event** option to trigger syncs on new or updated issues.
   6.  Save the webhook.

Repeat for all Repositories whose Issues you want synced to Motion.

DONE!

### Upgrading

Apply new database migrations to the remote database before deploying new Worker code, because the code can depend on columns a migration adds. `npm run deploy` does both in that order:

```bash
npm run deploy   # wrangler d1 migrations apply DB --remote && wrangler deploy
```


## 403s?

If you are seeing 403s for your Webhook Worker from GitHub and issues aren't syncing through, you may need to setup a Cloudflare WAF rule to skip some WAF checks for your Worker, as the payload of the Webhook event can include HTML, JS, etc...  if it is in your Issue description.

For the custom domain you have the Worker URL mapped to, in the Cloudflare Admin, go to Security -> WAF -> Custom Rules, and create a rule with a hostname or other match for your endpoint, and Skip All Managed Rules. You may need to expand More components to skip and also skip user agent blocking, brower integrity check, and Managed rules (Previous version), depending on your setup.


## Contributing

We welcome contributions! Please follow these steps:

1. **Fork the repository** and create your branch:
   ```bash
   git checkout -b feature/your-feature
   ```

2. **Make your changes** and test thoroughly.

3. **Submit a pull request** with a detailed description of your changes.

### Development Guidelines

- Keep code modular, following the structure laid out in `src/`.
- Add comments where necessary, and ensure functions are well-documented.
- Run `npm test` and `npm run typecheck` before opening a pull request. CI runs both on every pull request, along with a generated-types check and a dry-run bundle.

### Development

```bash
npm ci              # install dependencies
npm test            # Vitest in the Workers runtime, with local D1 and mocked Motion API calls
npm run typecheck   # tsc over src/ and test/
npm run cf-typegen  # regenerate worker-configuration.d.ts after changing wrangler.toml
```

`src/` typechecks against `worker-configuration.d.ts`, the runtime types `wrangler types` generates for the compatibility date and flags in `wrangler.toml`, so Node globals such as `Buffer` fail typecheck unless the runtime provides them. CI fails if the file is out of date. Secrets are declared in `src/env.ts`; `wrangler types` also reads a local `.dev.vars`, so move that file aside when regenerating or CI's check will fail.

Tests live in `test/`. They sign webhook requests with a test secret and apply the migrations in `migrations/` to a local D1 database. Tests marked `it.fails` describe the correct behavior for known open bugs; when a fix lands, change them to `it`.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

## Questions?

For any questions or feedback, feel free to [open an issue](https://github.com/your-username/github-motion-sync/issues) or reach out directly.
