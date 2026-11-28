# Free deployment

This app uses SQLite for balances, registrations, and rewards. Do not deploy it to a free service with an ephemeral filesystem: its local database can be erased on restart or redeploy. Render documents this limitation for free web services: https://render.com/docs/free.

The included Docker setup is intended for an Oracle Cloud Infrastructure Always Free VM. SQLite lives in the VM's persistent `data/` directory, and Caddy keeps its certificate data in persistent Docker volumes. Oracle's current Always Free limits are documented at https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm.

## 1. Create the free VM

1. Create an OCI Free Tier account and an Ubuntu 24.04 Ampere A1 VM within the current Always Free limits.
2. Assign it a public IPv4 address.
3. In the VM's network security rules, allow inbound TCP ports 80 and 443. Allow SSH port 22 only from your own IP address. UDP 443 is optional for HTTP/3.
4. Create a DNS A record for a domain or free subdomain and point it to the VM's public IPv4 address. Caddy will obtain and renew HTTPS certificates automatically.

## 2. Put the source on GitHub

Create a private GitHub repository, then from this project directory run:

```bash
git init
git add .
git status --short
git commit -m "Prepare FATHER CHRISTMAS for deployment"
git branch -M main
git remote add origin https://github.com/YOUR_ACCOUNT/father-christmas-santa.git
git push -u origin main
```

Check `git status` before committing. `.env`, `data/`, local database files, and backups are ignored; never commit passwords or the live database.

## 3. Start the app on the VM

Install Docker Engine and the Docker Compose plugin using Docker's official Ubuntu instructions: https://docs.docker.com/engine/install/ubuntu/.

Then SSH into the VM and run:

```bash
git clone https://github.com/YOUR_ACCOUNT/father-christmas-santa.git
cd father-christmas-santa
cp .env.example .env
nano .env
```

Set `PUBLIC_DOMAIN` to the DNS name pointed at the VM, and replace the admin username and password with private values. Do not share or commit `.env`.

Create the database directory and give the container's `node` user access:

```bash
mkdir -p data
sudo chown 1000:1000 data
chmod 700 data
```

To carry the current workspace's members and rewards over, create an online SQLite backup before uploading the source:

```bash
npm run backup
```

Securely copy the generated file from `data/backups/` to the VM as `/tmp/santa-import.db`, then install it before starting the app:

```bash
sudo install -o 1000 -g 1000 -m 600 /tmp/santa-import.db data/santa.db
```

This database contains user handles, wallet addresses, balances, and reward history. Keep the backup private. Skip this import if you want to start with a clean database.

Start the services:

```bash
docker compose up -d --build santa
docker compose exec santa npm run create-admin
docker compose up -d caddy
docker compose ps
docker compose logs --tail=100
```

The `create-admin` command uses the credentials in `.env` and creates or updates that administrator. If you imported the existing database, set `ADMIN_USERNAME` to the existing admin's username before running it.

After DNS is resolving and ports 80/443 are reachable, open `https://YOUR_DOMAIN`. The private admin page is at `https://YOUR_DOMAIN/admin`.

## Data and updates

The host `data/` directory keeps SQLite through container rebuilds and restarts. A fresh deployment starts with the default tasks and no registered members. The database is intentionally excluded from Git.

To deploy code updates later:

```bash
git pull
docker compose up -d --build
```

Run `docker compose exec santa npm run backup` on the VM regularly to create an online database backup under `data/backups/`. The free VM is not a substitute for off-site backups or a high-availability production service.
