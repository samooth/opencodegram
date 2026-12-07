# Two OpenCodegram instances on one VPS

You can run two projects from **one cloned repository** without editing the
tracked `docker-compose.yml`. Keep instance configuration in untracked `.env`
files, `data/`, project mounts, Docker named volumes and Compose project names.

## Requirements

1. **Two Telegram bots and two `TELEGRAM_BOT_TOKEN`s.** Telegram long polling
   allows only one consumer per token. Sharing a token makes the two bots fight
   over updates. Project `proj1` + `proj2` cannot share the bot.
2. Two separate project/repository directories on the host, for example
   `/opt/repos/proj1` and `/opt/repos/proj2`.
3. Same `ADMIN_TELEGRAM_USER_ID` / `ALLOWED_TELEGRAM_USER_IDS` can be reused;
   they do not share session state.
4. Separate ports per instance. Separate named volumes are created when Compose
   `COMPOSE_PROJECT_NAME` differs.

No model provider key duplication is required unless your accounts or usage are
meant to be isolated.

## Stop editing tracked `docker-compose.yml`

`.env`, `.env.*`, `data/`, `docker-compose.override.yml`, `.opencode/` are
ignored; `.env.example` remains tracked. Check before pulling:

```bash
cd ~/opencodegram
git check-ignore -v .env.proj1 .env.proj2 docker-compose.override.yml
git diff -- docker-compose.yml
```

If you already modified `docker-compose.yml`, first **back up your changes**:

```bash
git diff -- docker-compose.yml > /tmp/opencodegram-compose-local.patch
```

Then remove only that local tracked override so upstream can update it:

```bash
git restore docker-compose.yml
git pull --ff-only
```

Move persistent instance choices to `.env.proj1`, `.env.proj2`, or
`docker-compose.override.yml`. No `git add`, `git stash`, or `git stash pop` is
needed for ignored `.env*`, `data/`, `docker-compose.override.yml`. Do **not**
run `git add .`: it can stage private `.env` secrets if any were already tracked,
although `.gitignore` does not protect files that Git already tracks. If `.env`
was ever committed, stop publishing that value, rotate it, and use
`git rm --cached .env` (this removes it from Git's index, not your disk).

If you have *other* local tracked work, `git pull --autostash` exists, but the
explicit backup + restore + pull flow above is cleaner. Conflicts from unrelated
work are a separate Git question; don't discard them blindly.

## Create instance 1

```bash
cp .env.example .env.proj1
```

Fill at least:

```dotenv
# .env.proj1
COMPOSE_PROJECT_NAME=proj1
OPENCODEGRAM_ENV_FILE=.env.proj1

OPENCODE_SERVER_CONTAINER_NAME=proj1-opencode
OPENCODEGRAM_CONTAINER_NAME=proj1-bot

OPENCODE_HOST_PORT=49374
OPS_HOST_PORT=9090

OPENCODE_SERVER_PASSWORD=CHANGE_ME_PROJ1
TELEGRAM_BOT_TOKEN=CHANGE_ME_BOT_TOKEN_PROJ1
ADMIN_TELEGRAM_USER_ID=123456789
# ALLOWED_TELEGRAM_USER_IDS=123456789

OPENCODE_DIRECTORY=/opt/repos/proj1
OPENCODEGRAM_DATA_DIRECTORY=./data/proj1
OPENCODE_TARGET=minimal

# Required for proj1 + proj2 in current Compose, because Browse relay ports are
# published on the host even when Browse itself is disabled. Keep proj1 on
# 19988/19990/19991/19992; choose different values for proj2.
BROWSE_HOST_PORT_19988=19988
BROWSE_HOST_PORT_19990=19990
BROWSE_HOST_PORT_19991=19991
BROWSE_HOST_PORT_19992=19992

# `OPENCODE_BASE_URL` inside the bot is already http://opencode:49374.
```

## Create instance 2

```bash
cp .env.example .env.proj2
```

```dotenv
# .env.proj2
COMPOSE_PROJECT_NAME=proj2
OPENCODEGRAM_ENV_FILE=.env.proj2

OPENCODE_SERVER_CONTAINER_NAME=proj2-opencode
OPENCODEGRAM_CONTAINER_NAME=proj2-bot

OPENCODE_HOST_PORT=49375
OPS_HOST_PORT=9091

OPENCODE_SERVER_PASSWORD=CHANGE_ME_PROJ2
TELEGRAM_BOT_TOKEN=CHANGE_ME_BOT_TOKEN_PROJ2
ADMIN_TELEGRAM_USER_ID=123456789

OPENCODE_DIRECTORY=/opt/repos/proj2
OPENCODEGRAM_DATA_DIRECTORY=./data/proj2
OPENCODE_TARGET=minimal

BROWSE_HOST_PORT_19988=29988
BROWSE_HOST_PORT_19990=29990
BROWSE_HOST_PORT_19991=29991
BROWSE_HOST_PORT_19992=29992
```

Create host directories. The bot writes `/app/data` as uid `1000`; OpenCode can
usually read/write a mounted repo if host permissions allow it.

```bash
mkdir -p data/proj1 data/proj2 /opt/repos/proj1 /opt/repos/proj2
sudo chown -R 1000:1000 data/proj1 data/proj2
# Host repo permissions must allow the container user to read/write the project.
```

## Start both

```bash
docker compose -p proj1 --env-file .env.proj1 up -d --build
docker compose -p proj2 --env-file .env.proj2 up -d --build
```

Verify:

```bash
docker compose -p proj1 --env-file .env.proj1 ps
docker compose -p proj2 --env-file .env.proj2 ps
docker compose -p proj1 --env-file .env.proj1 logs -f
```

Each bot has its own `OPENCODE_DIRECTORY`, `/workspace`, SQLite `data/`,
OpenCode config/data volume, Playwright volume, container name, generated Telegram
session bindings, ports and `OPENCODE_SERVER_PASSWORD`. Choose a session whose
working directory is `/workspace`, or use `REPOS_DIRECTORY` only after mounting
additional repos intentionally.

### Ports

- `proj1`: OpenCode host `49374`, bot ops host `9090`.
- `proj2`: OpenCode host `49375`, bot ops host `9091`.
- `OPENCODE_HOST_PORT` is the *host* port; inside the container OpenCode stays
  on `49374`, and the bot reaches `opencode:49374`.
- `OPS_HOST_PORT` is the host port; inside the container `OPS_PORT=9090`.
- Container names and volumes are already namespaced by `-p`, but
  `container_name` in the base file is explicitly overridden per instance.

If `OPENCODE_TARGET=webdev` or `full`, `ENABLE_BROWSE=1`, `WEBHOOK_MODE=1` or
other optional services are used, separate any remaining extra host ports:
`BROWSE_HOST_PORT_19988`, `BROWSE_HOST_PORT_19990`, `BROWSE_HOST_PORT_19991`,
`BROWSE_HOST_PORT_19992`, `WEBHOOK_PORT`, `WEB_APP_URL`, `OPS_AUTH_TOKEN`, etc.
Browse itself is not required for two basic `minimal` instances, **but in the
current Compose file its four relay ports are still published**; use distinct
host ports per instance, or use a Docker Compose override with `!reset` to
remove Browse `ports` entries for `proj1`/`proj2`.

## Update one or both

```bash
docker compose -p proj1 --env-file .env.proj1 down   # keeps volumes; no `-v`
git pull --ff-only
docker compose -p proj1 --env-file .env.proj1 up -d --build

docker compose -p proj2 --env-file .env.proj2 down
docker compose -p proj2 --env-file .env.proj2 up -d --build
```

You can update `proj2` later without stopping or recreating `proj1`. If
`git pull` complains about local tracked changes, repeat the backup +
`git restore` flow above; don't use `git stash pop` onto a changed upstream.
Send a file to either bot; each session writes only inside its own
`OPENCODE_DIRECTORY`.
